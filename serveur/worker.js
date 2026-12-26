// Serveur « Instagram » de Ma Boîte à Recettes — à coller tel quel dans un Worker Cloudflare.
//
// Il reçoit un lien Instagram depuis l'appli, demande la publication à Apify (service de récupération),
// et renvoie la description et les images. La clé Apify reste ici, jamais dans l'appli.
//
// Réglages du Worker (Cloudflare → votre Worker → Paramètres → Variables et secrets) :
//   APIFY_TOKEN  (Secret)  : votre clé d'API Apify (Apify → Settings → API & Integrations)
// Seules les personnes connectées à l'appli (compte Google, projet Firebase ci-dessous) peuvent l'utiliser.

const PROJET_FIREBASE = "boite-a-recettes-b3934";
const ORIGINES = ["https://falcozmichael0-gif.github.io"];
const ACTEUR = "apify~instagram-scraper";
const HOTES_IMAGES = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;

export default {
  async fetch(req, env) {
    const origine = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINES.includes(origine) ? origine : ORIGINES[0],
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Vary": "Origin",
    };
    const json = (corps, statut = 200) => new Response(JSON.stringify(corps), { status: statut, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/etat") return json({ ok: true, service: "Ma Boîte à Recettes — Instagram", cleApify: !!env.APIFY_TOKEN });

    // Seules les personnes connectées à l'appli passent
    const jeton = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "") || url.searchParams.get("t") || "";
    if (!(await jetonValide(jeton))) return json({ ok: false, erreur: "connexion", message: "Connexion à l'appli requise." }, 401);

    // Image d'Instagram relayée (le navigateur n'a pas le droit de la lire directement)
    if (url.pathname === "/image") {
      let cible;
      try { cible = new URL(url.searchParams.get("u") || ""); } catch { return json({ ok: false, erreur: "image" }, 400); }
      if (cible.protocol !== "https:" || !HOTES_IMAGES.test(cible.hostname)) return json({ ok: false, erreur: "image" }, 400);
      const r = await fetch(cible.toString(), { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok) return json({ ok: false, erreur: "image", statut: r.status }, 502);
      return new Response(r.body, { headers: { ...cors, "Content-Type": r.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "private, max-age=3600" } });
    }

    if (url.pathname === "/instagram" && req.method === "POST") {
      if (!env.APIFY_TOKEN) return json({ ok: false, erreur: "config", message: "La clé Apify n'est pas enregistrée dans le serveur." }, 500);
      let lien;
      try { lien = new URL((await req.json()).url); } catch { return json({ ok: false, erreur: "lien", message: "Lien invalide." }, 400); }
      if (!/(^|\.)instagram\.com$/.test(lien.hostname)) return json({ ok: false, erreur: "lien", message: "Ce n'est pas un lien Instagram." }, 400);
      lien.search = ""; lien.hash = "";   // on enlève les paramètres de suivi (?igsh=…)

      // Deux façons de demander une publication à Apify : on essaie la seconde si la première ne renvoie rien
      let item = null, derniere = null;
      for (const resultsType of ["posts", "details"]) {
        const r = await fetch(`https://api.apify.com/v2/acts/${ACTEUR}/run-sync-get-dataset-items?timeout=120`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.APIFY_TOKEN },
          body: JSON.stringify({ directUrls: [lien.toString()], resultsType, resultsLimit: 1, addParentData: false }),
        });
        derniere = r.status;
        if (r.status === 401 || r.status === 403) return json({ ok: false, erreur: "apify-cle", message: "Clé Apify refusée : vérifiez-la dans les réglages du serveur." }, 502);
        if (r.status === 402) return json({ ok: false, erreur: "apify-credit", message: "Crédit Apify épuisé pour ce mois." }, 502);
        if (!r.ok) continue;
        const liste = await r.json().catch(() => []);
        item = (Array.isArray(liste) ? liste : []).find(x => x && !x.error && (x.caption || x.displayUrl || x.images?.length || x.childPosts?.length || x.latestPosts?.length));
        if (item?.latestPosts?.length && !item.caption) item = item.latestPosts[0];
        if (item) break;
      }
      if (!item) return json({ ok: false, erreur: "introuvable", message: "Publication introuvable ou privée.", statutApify: derniere }, 404);

      // Diagnostic : /instagram?brut=1 renvoie ce qu'Apify a répondu (pour corriger le serveur si besoin)
      if (url.searchParams.has("brut")) return json({ ok: true, brut: item });

      const images = [...new Set([
        item.displayUrl,
        ...(item.childPosts || []).map(c => c.displayUrl),
        ...(item.images || []),
      ].filter(u => typeof u === "string" && u.startsWith("https://")))].slice(0, 6);
      return json({
        ok: true,
        legende: String(item.caption || ""),
        auteur: item.ownerUsername || item.ownerFullName || "",
        type: item.type || "",
        video: item.type === "Video" || !!item.videoUrl,
        images,
        lien: item.url || lien.toString(),
      });
    }

    return json({ ok: false, erreur: "inconnu" }, 404);
  },
};

// ---- Vérification du jeton de connexion Firebase (signé par Google) ----
let cles = null, clesExpirent = 0;
async function clesGoogle() {
  if (cles && Date.now() < clesExpirent) return cles;
  const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  const { keys } = await r.json();
  cles = Object.fromEntries(await Promise.all(keys.map(async k => [k.kid,
    await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"])])));
  clesExpirent = Date.now() + 3600 * 1000;
  return cles;
}
const b64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function jetonValide(jeton) {
  try {
    const [h, p, sig] = jeton.split(".");
    const entete = JSON.parse(new TextDecoder().decode(b64url(h)));
    const contenu = JSON.parse(new TextDecoder().decode(b64url(p)));
    const maintenant = Date.now() / 1000;
    if (entete.alg !== "RS256" || contenu.aud !== PROJET_FIREBASE || contenu.iss !== "https://securetoken.google.com/" + PROJET_FIREBASE) return false;
    if (!(contenu.exp > maintenant) || !(contenu.iat <= maintenant + 300) || !contenu.sub) return false;
    const cle = (await clesGoogle())[entete.kid];
    return !!cle && await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cle, b64url(sig), new TextEncoder().encode(h + "." + p));
  } catch { return false; }
}
