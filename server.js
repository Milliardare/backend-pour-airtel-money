// server.js
import express from "express";
import axios from "axios";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import dotenv from "dotenv";
import Joi from "joi";
import admin from "firebase-admin";

dotenv.config();

const app = express();
app.set("trust proxy", true);
app.use(helmet());
app.use(express.json({ limit: "1mb" }));
app.use(morgan("tiny"));

// --- CORS ---
const allowedOrigins = (process.env.CORS_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error("Origin not allowed by CORS"));
  }
}));

// --- Firebase Admin ---
try {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(sa) });
  }
} catch (e) {
  console.error("Firebase Admin init error:", e.message);
}
const db = admin.firestore();

// --- Config Airtel ---
const AIRTEL = {
  baseURL: process.env.AIRTEL_BASE_URL || "https://openapiuat.airtel.africa",
  clientId: process.env.AIRTEL_CLIENT_ID,
  clientSecret: process.env.AIRTEL_CLIENT_SECRET,
  country: process.env.AIRTEL_COUNTRY || "GA",  // Gabon
  currency: process.env.AIRTEL_CURRENCY || "XAF"
};

// --- Cache token en mémoire ---
let tokenCache = { token: null, expiresAt: 0 };

async function getAirtelToken() {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresAt) return tokenCache.token;

  const url = `${AIRTEL.baseURL}/auth/oauth2/token`; // OAuth2 client_credentials
  const payload = {
    client_id: AIRTEL.clientId,
    client_secret: AIRTEL.clientSecret,
    grant_type: "client_credentials"
  };

  const { data } = await axios.post(url, payload, {
    headers: { "Content-Type": "application/json", "Accept": "*/*" }
  });
  // data: { access_token, expires_in }
  tokenCache.token = data.access_token;
  tokenCache.expiresAt = now + (data.expires_in - 30) * 1000; // marge
  return tokenCache.token;
}

// Normalise le MSISDN: enlève +241 si présent, supprime espaces
function normalizeMsisdn(msisdn) {
  const cleaned = (msisdn || "").replace(/\s+/g, "");
  return cleaned.replace(/^(\+?241)/, ""); // garde numéro sans indicatif
}

// --- Validation Joi pour /initiate ---
const initiateSchema = Joi.object({
  productId: Joi.string().required(),
  userId: Joi.string().required(),
  durationHours: Joi.number().integer().min(1).max(24 * 14).required(),
  amount: Joi.number().integer().min(100).required(),
  msisdn: Joi.string().required(),        // numéro du client (peut être +241xxxx -> on normalise)
  reference: Joi.string().default("vip")
});

// --- Initier la collecte (USSD Push) ---
app.post("/api/vip/initiate", async (req, res) => {
  try {
    const { value, error } = initiateSchema.validate(req.body);
    if (error) return res.status(400).json({ error: error.message });

    const { productId, userId, durationHours, amount, msisdn, reference } = value;

    const transactionId = `${Date.now()}`; // identifiant unique côté marchand
    const token = await getAirtelToken();

    const url = `${AIRTEL.baseURL}/merchant/v1/payments/`; // Collection API
    const body = {
      reference,
      subscriber: {
        country: AIRTEL.country,
        currency: AIRTEL.currency,
        msisdn: parseInt(normalizeMsisdn(msisdn), 10)
      },
      transaction: {
        amount: parseInt(amount, 10),
        country: AIRTEL.country,
        currency: AIRTEL.currency,
        id: transactionId
      }
    };

    const { data } = await axios.post(url, body, {
      headers: {
        "Content-Type": "application/json",
        "Accept": "*/*",
        "X-Country": AIRTEL.country,
        "X-Currency": AIRTEL.currency,
        "Authorization": `Bearer ${token}`
      }
    });

    // Enregistre un paiement PENDING dans Firestore
    const now = admin.firestore.Timestamp.now();
    const vipUntil = admin.firestore.Timestamp.fromMillis(Date.now() + durationHours * 3600 * 1000);

    await db.collection("vipPayments").doc(transactionId).set({
      productId, userId, durationHours, amount,
      msisdn, reference,
      status: "PENDING",
      createdAt: now,
      vipUntil
    });

    return res.json({
      ok: true,
      transactionId,
      airtel: data
    });
  } catch (e) {
    console.error("initiate error:", e.response?.data || e.message);
    return res.status(500).json({ error: "INITIATE_FAILED", detail: e.response?.data || e.message });
  }
});

// --- Vérifier le statut de la collecte ---
app.get("/api/vip/status/:transactionId", async (req, res) => {
  try {
    const { transactionId } = req.params;
    const token = await getAirtelToken();

    const url = `${AIRTEL.baseURL}/standard/v1/payments/${transactionId}`; // Check status
    const { data } = await axios.get(url, {
      headers: {
        "Content-Type": "application/json",
        "Accept": "*/*",
        "X-Country": AIRTEL.country,
        "X-Currency": AIRTEL.currency,
        "Authorization": `Bearer ${token}`
      }
    });

    // Exemple de statut côté Airtel: TS=success, TIP=in progress, TF=failed, TA=ambiguous
    const status = data?.data?.transaction?.status;

    // Mets à jour Firestore + Produit si succès
    if (status === "TS") {
      const payRef = db.collection("vipPayments").doc(transactionId);
      const snap = await payRef.get();
      if (snap.exists) {
        const p = snap.data();
        await payRef.update({ status: "SUCCESS", checkedAt: admin.firestore.Timestamp.now() });

        // Marquer le produit VIP jusqu'à vipUntil
        const prodRef = db.collection("produits").doc(p.productId);
        await prodRef.set(
          {
            isVip: true,
            vipUntil: p.vipUntil,
            vipLastTxn: transactionId
          },
          { merge: true }
        );
      }
    } else if (status === "TF") {
      await db.collection("vipPayments").doc(transactionId).set(
        { status: "FAILED", checkedAt: admin.firestore.Timestamp.now() },
        { merge: true }
      );
    }

    return res.json({ ok: true, airtel: data });
  } catch (e) {
    console.error("status error:", e.response?.data || e.message);
    return res.status(500).json({ error: "STATUS_FAILED", detail: e.response?.data || e.message });
  }
});

// --- Webhook (optionnel si tu configures un callback côté Airtel) ---
app.post("/api/vip/webhook/airtel", async (req, res) => {
  // Selon ce qu’envoie Airtel dans ton portail (si dispo)
  // Tu peux parser req.body et répercuter le statut comme ci-dessus.
  console.log("Webhook payload:", req.body);
  res.status(200).json({ received: true });
});

app.get("/", (_, res) => res.send("VIP backend up"));

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Server listening on :${PORT}`));
