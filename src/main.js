import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, getDoc, getDocs, setDoc, updateDoc, deleteDoc, deleteField, arrayUnion, arrayRemove, writeBatch } from "firebase/firestore";
import { firebaseConfig } from "./config.js";
import { CATEGORIES, MODELES, retranscrire, repererTexte, testerCle, ErreurRecette } from "./claude.js";
import { reduire, vignette, decouper, copierFichier } from "./photo.js";
import { recadrer } from "./recadrage.js";
import { retoucher } from "./retouche.js";
import { lireFrigo, classer, sansPrecision } from "./frigo.js";
import { ORDRE_RAYONS, AUTRES, ajouterArticle, lireSaisie, libelleQte, texteListe, arrondi, nombre } from "./courses.js";

const $ = s => document.querySelector(s);
const VERSION = __VERSION_APPLI__;   // remplacé à la construction (build.mjs)
const dateVersion = v => new Date(v.date).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const app = $("#app");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lire = k => { try { return localStorage.getItem(k); } catch { return null; } };
const ecrire = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

/* ---------- état ---------- */
let auth, db, utilisateur = null;
let recettes = [], courses = [], recettesChargees = false;
let filtre = "Toutes", recherche = "", tri = lire("tri") || "date";
let brouillon = { url: "", texte: "", images: [], photo: null };
let desabonnerPhoto = null;
let ctl = null, portionsVues = null, recetteVue = null, verrouEcran = null, veutEcran = false;
const desabonnements = [];
// Boîte partagée : les recettes et la liste de courses de la maison, ouvertes à plusieurs comptes Google
let boiteId = null, boite = null, profil = {}, invitationEnAttente = null;
const monEmail = () => (utilisateur.email || "").toLowerCase();
const moi = () => ({ nom: utilisateur.displayName || monEmail().split("@")[0], photo: utilisateur.photoURL || "", email: monEmail() });

const plateformes = { facebook: "Facebook", instagram: "Instagram", tiktok: "TikTok", autre: "Autre source" };
function plateforme(url) {
  const u = (url || "").toLowerCase();
  if (/facebook\.com|fb\.watch|fb\.com/.test(u)) return "facebook";
  if (/instagram\.com|instagr\.am/.test(u)) return "instagram";
  if (/tiktok\.com/.test(u)) return "tiktok";
  return "autre";
}
const tempsTotal = r => (r.tempsPreparation || 0) + (r.tempsCuisson || 0);
function duree(m) { if (!m) return "—"; if (m < 60) return m + " min"; const h = Math.floor(m / 60), r = m % 60; return h + " h" + (r ? " " + String(r).padStart(2, "0") : ""); }
function qte(i, f) { if (i.quantite == null || i.quantite === "") return i.unite || ""; return nombre(arrondi(Number(i.quantite) * f)) + (i.unite ? " " + i.unite : ""); }

function toast(msg) {
  document.querySelector(".toast")?.remove();
  const t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status"); t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

/* ---------- données (Firestore) ---------- */
// boites/{boite}               : membres (emails autorisés, noms, photos)
// boites/{boite}/recettes/{id} : recettes ;  photos/{id} : grandes photos ;  donnees/courses : liste de courses
// utilisateurs/{uid}/donnees/profil : boîte utilisée + ce que la personne a déjà vu (nouveautés)
// invitations/{email}          : boîte à rejoindre pour cette adresse Google
const colRecettes = () => collection(db, "boites", boiteId, "recettes");
const docCourses = () => doc(db, "boites", boiteId, "donnees", "courses");
const docPhoto = id => doc(db, "boites", boiteId, "photos", id);
const docBoite = (id = boiteId) => doc(db, "boites", id);
const docProfil = () => doc(db, "utilisateurs", utilisateur.uid, "donnees", "profil");
const docInvitation = email => doc(db, "invitations", email);

async function lireDoc(ref) {
  try { const s = await getDoc(ref); return s.exists() ? s.data() : null; }
  catch (e) { if (e.code === "permission-denied") return null; throw e; }
}

// Au démarrage : retrouve la boîte de la personne, rejoint celle où on l'a invitée, ou en crée une.
async function ouvrirBoite() {
  profil = (await lireDoc(docProfil())) || {};
  const invitation = await lireDoc(docInvitation(monEmail())).catch(() => null);
  if (profil.boite && await lireDoc(docBoite(profil.boite))) boiteId = profil.boite;
  else if (invitation && await lireDoc(docBoite(invitation.boite))) await changerDeBoite(invitation.boite, false);
  else boiteId = await creerBoite();
  invitationEnAttente = invitation && invitation.boite !== boiteId ? invitation : null;
  boite = await lireDoc(docBoite()).catch(() => null);
  await setDoc(docBoite(), { membres: { [utilisateur.uid]: moi() } }, { merge: true }).catch(() => {});   // nom et photo à jour
}

async function creerBoite() {
  const ref = doc(collection(db, "boites"));
  await setDoc(ref, { proprietaire: utilisateur.uid, emails: [monEmail()], membres: { [utilisateur.uid]: moi() }, creee: new Date().toISOString() });
  boiteId = ref.id;
  await migrerAnciennesDonnees();
  profil = { boite: ref.id, vuJusqua: new Date().toISOString(), vues: [] };
  await setDoc(docProfil(), profil, { merge: true });
  return ref.id;
}

// Versions 1.0 à 1.7 : les données étaient rangées par personne. On les recopie dans la boîte (les originaux restent en place).
async function migrerAnciennesDonnees() {
  const base = ["utilisateurs", utilisateur.uid];
  const auteur = { uid: utilisateur.uid, nom: moi().nom };
  const anciennes = await getDocs(collection(db, ...base, "recettes")).catch(() => null);
  if (anciennes?.size) {
    const docs = anciennes.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const lot = writeBatch(db);
      for (const d of docs.slice(i, i + 400)) lot.set(doc(colRecettes(), d.id), { auteur, ...d.data() });
      await lot.commit();
    }
  }
  const photos = await getDocs(collection(db, ...base, "photos")).catch(() => null);
  for (const d of photos?.docs || []) await setDoc(docPhoto(d.id), d.data());
  const anciennesCourses = await lireDoc(doc(db, ...base, "donnees", "courses")).catch(() => null);
  await setDoc(docCourses(), { articles: versDico(anciennesCourses?.articles) });
}

// Rejoindre une autre boîte (invitation). copier = recopier d'abord ses propres recettes dans la nouvelle boîte.
async function changerDeBoite(id, copier) {
  if (copier && boiteId) {
    const mes = await getDocs(colRecettes());
    const photos = await getDocs(collection(db, "boites", boiteId, "photos")).catch(() => null);
    for (const d of mes.docs) await setDoc(doc(db, "boites", id, "recettes", d.id), d.data());
    for (const d of photos?.docs || []) await setDoc(doc(db, "boites", id, "photos", d.id), d.data());
  }
  boiteId = id;
  profil = { ...profil, boite: id, vuJusqua: new Date().toISOString(), vues: [] };
  await setDoc(docProfil(), profil, { merge: true });
  await setDoc(docBoite(), { membres: { [utilisateur.uid]: moi() } }, { merge: true });
}

function ecouterDonnees() {
  desabonnements.push(onSnapshot(colRecettes(), snap => {
    recettes = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    recettesChargees = true;
    majBadges(); rafraichir();
  }, e => toast("Synchronisation impossible : " + e.code)));
  desabonnements.push(onSnapshot(docCourses(), snap => {
    courses = Object.values(versDico(snap.data()?.articles)).map(a => structuredClone(a));
    majBadges(); rafraichir();
  }, () => {}));
  desabonnements.push(onSnapshot(docBoite(), snap => {
    if (!snap.exists()) return;
    boite = snap.data();
    if (route().v === "reglages") majPartage();
  }, e => { if (e.code === "permission-denied") { toast("Vous n'avez plus accès à cette boîte."); setTimeout(() => location.reload(), 2500); } }));
  desabonnements.push(onSnapshot(docProfil(), snap => {
    if (!snap.exists() || snap.metadata.hasPendingWrites) return;
    profil = { ...profil, ...snap.data() };
    majBadges(); if (route().v === "recettes") majListe();
  }, () => {}));
}

async function enregistrerRecette(r) {
  const ref = r.id ? doc(colRecettes(), r.id) : doc(colRecettes());
  const { id, ...corps } = r;
  await setDoc(ref, corps);   // hors connexion : enregistré sur l'appareil puis envoyé au retour du réseau
  return ref.id;
}

// Qui a ajouté la recette (nom à jour depuis la liste des membres de la boîte)
function auteurDe(r) {
  if (!r.auteur?.uid) return null;
  const m = boite?.membres?.[r.auteur.uid];
  return { nom: m?.nom || r.auteur.nom || "?", photo: m?.photo || "", moi: r.auteur.uid === utilisateur.uid };
}
const prenom = nom => String(nom || "").split(/\s+/)[0];

// Nouveautés : recettes ajoutées par les autres membres depuis ma dernière visite, pas encore ouvertes
const estNouvelle = r => !!(r.auteur?.uid && r.auteur.uid !== utilisateur.uid && profil.vuJusqua && String(r.ajouteLe) > profil.vuJusqua && !(profil.vues || []).includes(r.id));
function marquerVue(r) {
  if (!estNouvelle(r)) return;
  profil.vues = [...(profil.vues || []), r.id];
  updateDoc(docProfil(), { vues: arrayUnion(r.id) }).catch(() => {});
  majBadges();
}
function toutMarquerVu() {
  profil = { ...profil, vuJusqua: new Date().toISOString(), vues: [] };
  setDoc(docProfil(), { vuJusqua: profil.vuJusqua, vues: [] }, { merge: true }).catch(() => {});
  filtre = "Toutes"; majBadges(); majListe();
}

// La grande photo vit dans son propre document (lu seulement sur la fiche) ; la vignette reste dans la recette pour la liste.
async function enregistrerPhoto(id, fichier) {
  const [grande, petite] = await Promise.all([reduire(fichier, 1280, 700000), vignette(fichier)]);
  await setDoc(docPhoto(id), { image: grande });
  const r = recettes.find(x => x.id === id);
  if (r) await enregistrerRecette({ ...r, vignette: petite });
}
async function retirerPhoto(r) {
  await deleteDoc(docPhoto(r.id));
  const { vignette: _, ...reste } = r;
  await enregistrerRecette(reste);
}

// Liste de courses : un article par champ, pour que deux personnes puissent cocher en même temps sans s'écraser.
const versDico = a => Array.isArray(a) ? Object.fromEntries(a.map(x => [x.id, x])) : (a || {});
function ajouterAuxCourses(items) {
  const touches = items.map(i => ajouterArticle(courses, i)).filter(Boolean);
  if (!touches.length) return 0;
  setDoc(docCourses(), { articles: Object.fromEntries(touches.map(a => [a.id, a])) }, { merge: true }).catch(e => toast("Liste non enregistrée : " + e.code));
  majBadges(); rafraichir();
  return touches.length;
}
function cocherArticle(id, coche) {
  const a = courses.find(x => x.id === id); if (!a) return;
  a.coche = coche;
  setDoc(docCourses(), { articles: { [id]: { coche } } }, { merge: true }).catch(e => toast("Liste non enregistrée : " + e.code));
  majBadges(); rafraichir();
}
function retirerArticles(ids) {
  if (!ids.length) return;
  courses = courses.filter(c => !ids.includes(c.id));
  updateDoc(docCourses(), Object.fromEntries(ids.map(id => [`articles.${id}`, deleteField()]))).catch(e => toast("Liste non enregistrée : " + e.code));
  majBadges(); rafraichir();
}
function viderCourses() {
  courses = [];
  setDoc(docCourses(), { articles: {} }).catch(e => toast("Liste non enregistrée : " + e.code));
  majBadges(); rafraichir();
}
function majBadges() {
  const n = courses.filter(c => !c.coche).length;
  $("#badge").hidden = !n; $("#badge").textContent = n;
  const nv = recettes.filter(estNouvelle).length;
  $("#badge-nouv").hidden = !nv; $("#badge-nouv").textContent = nv;
}

/* ---------- routage ---------- */
function route() {
  const [v, id] = (location.hash.slice(1) || "recettes").split("/");
  return { v: ["recettes", "recette", "frigo", "ajouter", "courses", "reglages"].includes(v) ? v : "recettes", id };
}
function afficher() {
  if (!utilisateur) return;
  const { v, id } = route();
  if (v !== "recette") { liberEcran(); desabonnerPhoto?.(); desabonnerPhoto = null; }
  document.querySelectorAll(".nav a").forEach(a => a.classList.toggle("on", a.dataset.v === (v === "recette" || v === "frigo" ? "recettes" : v)));
  ({ recettes: vueRecettes, recette: () => vueRecette(id), frigo: vueFrigo, ajouter: vueAjouter, courses: vueCourses, reglages: vueReglages })[v]();
  window.scrollTo(0, 0);
}
// Données arrivées : on met à jour seulement les parties qui en dépendent (sans effacer une saisie en cours).
function rafraichir() {
  const { v, id } = route();
  if (v === "recettes") majListe();
  else if (v === "recette" && recettesChargees) {
    const r = recettes.find(x => x.id === id);
    if (!r || !recetteVue || recetteVue.id !== id || JSON.stringify(r) !== JSON.stringify(recetteVue)) vueRecette(id);
  }
  else if (v === "courses") majCourses();
  else if (v === "frigo") majFrigo();
}
window.addEventListener("hashchange", afficher);

/* ---------- connexion ---------- */
const logoGoogle = `<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>`;

function vueConnexion(msg = "") {
  $("#nav").hidden = true;
  app.innerHTML = `<section class="accueil">
    <h1 class="titre">Ma Boîte <span class="o">à</span> Recettes</h1>
    <p>Vos recettes Facebook et Instagram, retranscrites et rangées. Les mêmes sur votre téléphone et votre PC.</p>
    <button class="btn plein large google" id="connexion">${logoGoogle} Se connecter avec Google</button>
    <p class="statut ${msg ? "err" : ""}" id="c-statut">${esc(msg)}</p>
  </section>`;
  $("#connexion").onclick = async () => {
    const fournisseur = new GoogleAuthProvider();
    try { await signInWithPopup(auth, fournisseur); }
    catch (e) {
      if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") await signInWithRedirect(auth, fournisseur);
      else if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") $("#c-statut").textContent = "Connexion impossible (" + e.code + ").";
    }
  };
}

function vueSansConfig() {
  app.innerHTML = `<section class="accueil"><h1 class="titre">Ma Boîte <span class="o">à</span> Recettes</h1>
    <p class="note">L'appli n'est pas encore reliée à votre projet Firebase. La configuration est à ajouter dans <code>src/config.js</code>.</p></section>`;
}

/* ---------- vue : liste des recettes ---------- */
function vueRecettes() {
  app.innerHTML = `<section class="view">
    <div class="row between"><h1 class="titre">Mes recettes</h1><span class="sous" id="compte"></span></div>
    <a class="btn discret frigo-lien" href="#frigo">🧊 Qu'est-ce que je peux cuisiner avec mon frigo ?</a>
    <div class="row">
      <input type="search" id="recherche" placeholder="🔍 Chercher un plat, un ingrédient…" aria-label="Rechercher" value="${esc(recherche)}" style="flex:1 1 220px">
      <select id="tri" aria-label="Trier" style="width:auto">
        <option value="date">Plus récentes</option><option value="titre">A → Z</option><option value="temps">Plus rapides</option>
      </select>
    </div>
    <div class="chips" id="chips"></div>
    <div class="liste" id="liste"></div>
  </section>`;
  $("#tri").value = tri;
  $("#recherche").oninput = e => { recherche = e.target.value; majListe(); };
  $("#tri").onchange = e => { tri = e.target.value; ecrire("tri", tri); majListe(); };
  $("#chips").onclick = e => { const c = e.target.closest(".chip"); if (c) { filtre = c.dataset.cat; majListe(); } };
  majListe();
}
function majListe() {
  if (!$("#liste")) return;
  $("#compte").textContent = recettesChargees ? `${recettes.length} recette${recettes.length > 1 ? "s" : ""}` : "Synchronisation…";
  const nb = {}; recettes.forEach(r => nb[r.categorie] = (nb[r.categorie] || 0) + 1);
  const favs = recettes.filter(r => r.favori).length;
  const nouv = recettes.filter(estNouvelle).length;
  const cats = ["Toutes", ...(nouv ? ["Nouveautés"] : []), ...(favs ? ["Favoris"] : []), ...CATEGORIES.filter(c => nb[c]), ...Object.keys(nb).filter(c => !CATEGORIES.includes(c))];
  if (!cats.includes(filtre)) filtre = "Toutes";
  $("#chips").innerHTML = cats.map(c => `<button class="chip" data-cat="${esc(c)}" aria-pressed="${c === filtre}">${c === "Favoris" ? "★ " : c === "Nouveautés" ? "🆕 " : ""}${esc(c)}<small>${c === "Toutes" ? recettes.length : c === "Favoris" ? favs : c === "Nouveautés" ? nouv : nb[c]}</small></button>`).join("");
  const q = recherche.trim().toLowerCase();
  let l = recettes.filter(r => filtre === "Toutes" || (filtre === "Favoris" ? r.favori : filtre === "Nouveautés" ? estNouvelle(r) : r.categorie === filtre));
  if (q) l = l.filter(r => [r.titre, r.categorie, ...(r.tags || []), ...(r.ingredients || []).map(i => i.nom)].join(" ").toLowerCase().includes(q));
  l.sort((a, b) => tri === "titre" ? a.titre.localeCompare(b.titre, "fr") : tri === "temps" ? (tempsTotal(a) || 1e9) - (tempsTotal(b) || 1e9) : String(b.ajouteLe).localeCompare(String(a.ajouteLe)));
  if (!recettesChargees) { $("#liste").innerHTML = `<div class="vide">Chargement de vos recettes…</div>`; return; }
  if (!recettes.length) { $("#liste").innerHTML = `<div class="vide">Votre carnet est vide.<br><br><a class="btn plein" href="#ajouter">+ Ajouter une première recette</a><br><br>Vous aviez des recettes dans la version claude.ai ? Importez-les depuis <a href="#reglages">Réglages</a>.</div>`; return; }
  const plusieurs = Object.keys(boite?.membres || {}).length > 1;
  $("#liste").innerHTML = (filtre === "Nouveautés" ? `<button class="btn discret petit" id="tout-vu">✔ Tout marquer comme vu</button>` : "") + (l.length ? l.map(r => `
    <a class="carte${r.vignette ? " avec-photo" : ""}" href="#recette/${esc(r.id)}">
      <span class="txt">
        <span class="cat">${estNouvelle(r) ? `<span class="nouveau">Nouveau</span>` : ""}${esc(r.categorie)}${r.favori ? " ★" : ""}</span>
        <b>${esc(r.titre)}</b>
        <span class="meta"><span>⏱ ${duree(tempsTotal(r))}</span>${r.portions ? `<span>${r.portions} pers.</span>` : ""}${plusieurs && auteurDe(r) ? `<span>par ${esc(auteurDe(r).moi ? "moi" : prenom(auteurDe(r).nom))}</span>` : `<span>${esc(plateformes[r.plateforme] || "")}</span>`}</span>
      </span>
      ${r.vignette ? `<img class="mini" src="${r.vignette}" alt="" loading="lazy">` : ""}
    </a>`).join("") : `<div class="vide">Aucune recette ne correspond.</div>`);
  $("#tout-vu")?.addEventListener("click", toutMarquerVu);
}

/* ---------- vue : une recette ---------- */
function vueRecette(id) {
  const r = recettes.find(x => x.id === id);
  if (!r) { app.innerHTML = `<section class="view"><a class="retour" href="#recettes">← Mes recettes</a><div class="vide">${recettesChargees ? "Cette recette n'existe plus." : "Chargement…"}</div></section>`; return; }
  if (recetteVue?.id !== id) portionsVues = r.portions || null;
  recetteVue = r;
  marquerVue(r);
  const auteur = auteurDe(r);
  const f = r.portions && portionsVues ? portionsVues / r.portions : 1;
  app.innerHTML = `<article class="view">
    <a class="retour" href="#recettes">← Mes recettes</a>
    <div class="row"><span class="cat">${esc(r.categorie)}</span><span class="sous">${esc(plateformes[r.plateforme] || "")}</span></div>
    ${auteur ? `<p class="auteur">${auteur.photo ? `<img src="${esc(auteur.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="initiale">${esc(auteur.nom[0] || "?")}</span>`} Ajoutée par ${esc(auteur.moi ? "vous" : auteur.nom)}${r.ajouteLe ? ` le ${new Date(r.ajouteLe).toLocaleDateString("fr-FR")}` : ""}</p>` : ""}
    <h1 class="titre">${esc(r.titre)}</h1>
    ${(r.tags || []).length ? `<div class="tags">${r.tags.map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
    ${r.vignette ? `<figure class="polaroid"><img id="photo" src="${r.vignette}" alt="Photo du plat : ${esc(r.titre)}"></figure>` : ""}
    <div class="faits">
      <div class="fait"><b>${duree(r.tempsPreparation)}</b><span>Préparation</span></div>
      <div class="fait"><b>${duree(r.tempsCuisson)}</b><span>Cuisson</span></div>
      <div class="fait"><b>${duree(tempsTotal(r))}</b><span>Total</span></div>
      <div class="fait"><b>${esc(r.difficulte || "—")}</b><span>Difficulté</span></div>
    </div>
    <div class="row">
      <button class="btn plein" id="versCourses">🛒 Ajouter aux courses</button>
      <button class="btn discret" id="partager">📤 Partager</button>
      <label class="btn discret fichier">📷 ${r.vignette ? "Changer la photo" : "Ajouter une photo"}<input type="file" id="e-photo" accept="image/*"></label>
      ${"wakeLock" in navigator ? `<button class="btn discret" id="ecran" aria-pressed="${veutEcran}">${veutEcran ? "☀️ Écran gardé allumé" : "☀️ Garder l'écran allumé"}</button>` : ""}
    </div>
    <div class="colonnes">
      <div>
        <h2 class="sec">Ingrédients ${r.portions ? `<span class="portions"><button data-p="-1" aria-label="Moins de personnes">−</button><span>${portionsVues} pers.</span><button data-p="1" aria-label="Plus de personnes">+</button></span>` : ""}</h2>
        <ul class="ing">${(r.ingredients || []).map(i => `<li><span class="q">${esc(qte(i, f))}</span><span>${esc(i.nom)}</span></li>`).join("")}</ul>
      </div>
      <div>
        <h2 class="sec">Étapes</h2>
        <ol class="etapes">${(r.etapes || []).map(e => `<li>${esc(e)}</li>`).join("")}</ol>
        ${r.astuces ? `<p class="note"><b>Astuce :</b> ${esc(r.astuces)}</p>` : ""}
      </div>
    </div>
    ${r.sourceUrl ? `<p>Publication d'origine : <a href="${esc(r.sourceUrl)}" target="_blank" rel="noopener">ouvrir le lien</a></p>` : ""}
    ${r.texteOriginal ? `<details><summary>Voir le texte d'origine</summary><pre>${esc(r.texteOriginal)}</pre></details>` : ""}
    <div class="edition">
      <div class="field"><label for="e-titre">Titre</label><input type="text" id="e-titre" value="${esc(r.titre)}"></div>
      <div class="field"><label for="e-cat">Catégorie</label><select id="e-cat">${[...new Set([...CATEGORIES, r.categorie])].map(c => `<option ${c === r.categorie ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="field"><label for="e-tags">Étiquettes <span class="hint">(séparées par des virgules)</span></label><input type="text" id="e-tags" value="${esc((r.tags || []).join(", "))}"></div>
      <div class="row">
        <button class="btn" id="e-enreg">Enregistrer</button>
        ${r.vignette ? `<button class="btn discret" id="e-recadrer">✂️ Recadrer la photo</button><button class="btn discret" id="e-gomme">🧽 Effacer du texte</button><button class="btn discret" id="e-sansphoto">Retirer la photo</button>` : ""}
        <button class="btn discret" id="e-fav">${r.favori ? "★ Retirer des favoris" : "☆ Favori"}</button>
        <button class="btn danger" id="e-suppr">Supprimer</button>
      </div>
    </div>
    <p class="statut" id="e-statut"></p>
  </article>`;

  // Grande photo : chargée à part, elle remplace la vignette dès qu'elle arrive (gardée sur l'appareil pour les visites suivantes).
  desabonnerPhoto?.(); desabonnerPhoto = null;
  if (r.vignette) desabonnerPhoto = onSnapshot(docPhoto(id), s => { const img = $("#photo"); if (img && s.exists() && s.data().image) img.src = s.data().image; }, () => {});
  $("#e-photo").onchange = async e => {
    let f = e.target.files[0]; if (!f) return;
    f = await copierFichier(f); e.target.value = "";
    const zone = await recadrer(f); if (!zone) return;
    try { f = await decouper(f, zone); } catch (err) { toast(err.message); return; }
    toast("Enregistrement de la photo…");
    try { await enregistrerPhoto(id, f); toast("Photo enregistrée."); } catch (err) { toast("Photo non enregistrée : " + (err.code || err.message)); }
  };
  const btnRecadrer = $("#e-recadrer");
  if (btnRecadrer) btnRecadrer.onclick = async () => {
    const src = $("#photo")?.src; if (!src) return;
    const actuelle = new File([await (await fetch(src)).blob()], "photo.jpg", { type: "image/jpeg" });
    const zone = await recadrer(actuelle); if (!zone) return;
    try { await enregistrerPhoto(id, await decouper(actuelle, zone)); toast("Photo recadrée."); } catch (err) { toast("Photo non enregistrée : " + (err.code || err.message)); }
  };
  const btnGomme = $("#e-gomme");
  if (btnGomme) btnGomme.onclick = async () => {
    const src = $("#photo")?.src; if (!src) return;
    const actuelle = new File([await (await fetch(src)).blob()], "photo.jpg", { type: "image/jpeg" });
    const cle = lire("cle-api");
    const detecter = cle ? image => repererTexte({ cle, modele: lire("modele") || "precis", image }) : null;
    const retouchee = await retoucher(actuelle, { detecter }); if (!retouchee) return;
    try { await enregistrerPhoto(id, retouchee); toast("Photo retouchée."); } catch (err) { toast("Photo non enregistrée : " + (err.code || err.message)); }
  };
  const sansPhoto = $("#e-sansphoto");
  if (sansPhoto) sansPhoto.onclick = () => retirerPhoto(r).then(() => toast("Photo retirée."), err => toast("Erreur : " + err.code));
  app.querySelector(".colonnes").onclick = e => {
    const b = e.target.closest("[data-p]");
    if (b) { portionsVues = Math.max(1, (portionsVues || 1) + Number(b.dataset.p)); vueRecette(id); }
  };
  $("#partager").onclick = () => partagerRecette(r, f);
  $("#versCourses").onclick = () => {
    const n = ajouterAuxCourses((r.ingredients || []).map(i => ({ nom: i.nom, quantite: i.quantite == null ? null : Number(i.quantite) * f, unite: i.unite || "", de: r.titre })));
    toast(`${n} ingrédient${n > 1 ? "s" : ""} ajouté${n > 1 ? "s" : ""} aux courses${r.portions ? ` (pour ${portionsVues} pers.)` : ""}.`);
  };
  const btnEcran = $("#ecran");
  if (btnEcran) btnEcran.onclick = async () => {
    if (veutEcran) liberEcran(); else { veutEcran = true; await bloquerEcran(); }
    vueRecette(id);
  };
  const st = $("#e-statut");
  $("#e-enreg").onclick = async () => {
    try {
      await enregistrerRecette({ ...r, titre: $("#e-titre").value.trim() || r.titre, categorie: $("#e-cat").value, tags: $("#e-tags").value.split(",").map(s => s.trim()).filter(Boolean) });
      toast("Modifications enregistrées.");
    } catch (e) { st.className = "statut err"; st.textContent = "Enregistrement impossible (" + e.code + ")."; }
  };
  $("#e-fav").onclick = () => enregistrerRecette({ ...r, favori: !r.favori }).catch(e => toast("Erreur : " + e.code));
  $("#e-suppr").onclick = async e => {
    if (!e.target.dataset.ok) { e.target.dataset.ok = "1"; e.target.textContent = "Confirmer la suppression"; st.className = "statut"; st.textContent = "Touchez à nouveau pour supprimer définitivement."; return; }
    await Promise.all([deleteDoc(doc(colRecettes(), r.id)), deleteDoc(docPhoto(r.id))]).catch(err => toast("Erreur : " + err.code));
    location.hash = "#recettes";
  };
}
// Envoie la recette mise en forme (avec la photo quand l'appareil le permet) par WhatsApp, SMS, e-mail…
async function partagerRecette(r, f) {
  const pers = r.portions ? (portionsVues || r.portions) : null;
  const texte = [
    r.titre.toUpperCase(),
    [pers ? `${pers} pers.` : "", tempsTotal(r) ? `⏱ ${duree(tempsTotal(r))}` : "", r.difficulte].filter(Boolean).join(" · "),
    "", "INGRÉDIENTS",
    ...(r.ingredients || []).map(i => `- ${(qte(i, f) + " " + i.nom).trim()}`),
    "", "ÉTAPES",
    ...(r.etapes || []).map((e, n) => `${n + 1}. ${e}`),
    ...(r.astuces ? ["", "Astuce : " + r.astuces] : []),
    ...(r.sourceUrl ? ["", "Source : " + r.sourceUrl] : []),
  ].join("\n");
  const donnees = { title: r.titre, text: texte };
  const img = $("#photo")?.src;
  if (img?.startsWith("data:")) {
    try {
      const fichier = new File([await (await fetch(img)).blob()], "photo-plat.jpg", { type: "image/jpeg" });
      if (navigator.canShare?.({ ...donnees, files: [fichier] })) donnees.files = [fichier];
    } catch {}
  }
  if (navigator.share) {
    try { await navigator.share(donnees); return; }
    catch (e) { if (e.name === "AbortError") return; delete donnees.files; try { await navigator.share(donnees); return; } catch (e2) { if (e2.name === "AbortError") return; } }
  }
  try { await navigator.clipboard.writeText(texte); toast("Recette copiée : collez-la dans un message."); }
  catch { toast("Partage impossible sur cet appareil."); }
}

/* ---------- vue : que cuisiner avec mon frigo ---------- */
function vueFrigo() {
  const placard = lire("frigo-placard") !== "non";
  app.innerHTML = `<section class="view">
    <a class="retour" href="#recettes">← Mes recettes</a>
    <h1 class="titre">Mon frigo</h1>
    <div class="carton">
      <div class="field"><label for="frigo">Ce que j'ai sous la main <span class="hint">(séparé par des virgules)</span></label>
        <textarea id="frigo" style="min-height:90px" placeholder="ex. poulet, crème, courgette, feta, pâtes">${esc(lire("frigo") || "")}</textarea></div>
      <label class="coche-ligne"><input type="checkbox" id="placard" ${placard ? "checked" : ""}> J'ai les basiques du placard (sel, poivre, huile, sucre, farine, épices…)</label>
      <div class="row"><button class="btn discret" id="frigo-vider">Effacer</button></div>
    </div>
    <div id="frigo-res" class="view"></div>
  </section>`;
  let minuterie;
  $("#frigo").oninput = e => { clearTimeout(minuterie); minuterie = setTimeout(() => { ecrire("frigo", e.target.value); majFrigo(); }, 250); };
  $("#placard").onchange = e => { ecrire("frigo-placard", e.target.checked ? "oui" : "non"); majFrigo(); };
  $("#frigo-vider").onclick = () => { ecrire("frigo", ""); $("#frigo").value = ""; majFrigo(); };
  $("#frigo-res").onclick = e => {
    const b = e.target.closest("[data-manque]"); if (!b) return;
    const x = derniersResultats.find(y => y.r.id === b.dataset.manque); if (!x) return;
    ajouterAuxCourses(x.manquants.map(i => ({ nom: i.nom, quantite: i.quantite == null ? null : Number(i.quantite), unite: i.unite || "", de: x.r.titre })));
    toast(`${x.manquants.length} article${x.manquants.length > 1 ? "s" : ""} ajouté${x.manquants.length > 1 ? "s" : ""} aux courses.`);
  };
  majFrigo();
}
let derniersResultats = [];
function majFrigo() {
  const zone = $("#frigo-res"); if (!zone) return;
  const produits = lireFrigo($("#frigo").value);
  if (!produits.length) { zone.innerHTML = `<div class="vide">Tapez quelques ingrédients : vos recettes s'affichent de la plus faisable à la moins faisable.</div>`; derniersResultats = []; return; }
  derniersResultats = classer(recettes, produits, $("#placard").checked);
  if (!derniersResultats.length) { zone.innerHTML = `<div class="vide">Aucune recette n'utilise ces ingrédients. Essayez d'en ajouter d'autres.</div>`; return; }
  zone.innerHTML = derniersResultats.map(x => `
    <div class="carte frigo-carte${x.r.vignette ? " avec-photo" : ""}">
      <span class="txt">
        <span class="row between"><span class="cat">${esc(x.r.categorie)}</span><span class="jauge" title="${x.trouves.length} sur ${x.total}"><i style="width:${Math.round(x.score * 100)}%"></i></span></span>
        <a href="#recette/${esc(x.r.id)}"><b>${esc(x.r.titre)}</b></a>
        <span class="meta">${x.manquants.length ? `Il manque : ${x.manquants.map(i => esc(sansPrecision(i.nom))).join(", ")}` : "✔ Vous avez tout !"}</span>
        ${x.manquants.length ? `<button class="btn discret petit" data-manque="${esc(x.r.id)}">🛒 Ajouter ce qui manque aux courses</button>` : ""}
      </span>
      ${x.r.vignette ? `<img class="mini" src="${x.r.vignette}" alt="">` : ""}
    </div>`).join("");
}

// Mode cuisine : l'écran ne se met pas en veille pendant qu'on suit la recette.
async function bloquerEcran() {
  try { verrouEcran = await navigator.wakeLock.request("screen"); verrouEcran.addEventListener("release", () => { verrouEcran = null; }); }
  catch { veutEcran = false; toast("Impossible de garder l'écran allumé ici."); }
}
function liberEcran() { veutEcran = false; if (verrouEcran) { verrouEcran.release().catch(() => {}); verrouEcran = null; } }
// Android relâche le verrou quand l'appli passe en arrière-plan : on le reprend au retour.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && veutEcran && !verrouEcran && route().v === "recette") bloquerEcran(); });

/* ---------- Instagram : publication récupérée par notre serveur (Cloudflare + Apify) ---------- */
const serveurInstagram = () => String(boite?.serveurInstagram || "").replace(/\/+$/, "");
const estInstagram = u => /^https?:\/\/(www\.)?instagram\.com\/(p|reel|reels|tv)\//i.test(String(u || "").trim());

async function recupererInstagram(lien, signal) {
  const base = serveurInstagram();
  const jeton = await utilisateur.getIdToken();
  let rep;
  try {
    rep = await fetch(base + "/instagram", { method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: "Bearer " + jeton }, body: JSON.stringify({ url: lien }) });
  } catch (e) {
    if (e.name === "AbortError") throw new ErreurRecette("Retranscription arrêtée.");
    throw new ErreurRecette("Le serveur Instagram ne répond pas. Vérifiez son adresse dans Réglages, ou ajoutez une capture.");
  }
  const d = await rep.json().catch(() => ({}));
  if (!d.ok) throw new ErreurRecette((d.message || "Publication non récupérée.") + " Ajoutez plutôt une capture d'écran.");
  const images = [];
  for (const [i, u] of (d.images || []).entries()) {
    try {
      const r = await fetch(base + "/image?u=" + encodeURIComponent(u), { signal, headers: { Authorization: "Bearer " + jeton } });
      if (r.ok) { const b = await r.blob(); images.push(new File([b], `instagram-${i + 1}.jpg`, { type: b.type || "image/jpeg" })); }
    } catch {}
  }
  return { legende: d.legende || "", images, video: !!d.video, lien: d.lien || lien };
}

/* ---------- vue : ajouter ---------- */
function vueAjouter() {
  const cle = lire("cle-api");
  app.innerHTML = `<section class="view">
    <h1 class="titre">Ajouter une recette</h1>
    ${cle ? "" : `<p class="note">Pour retranscrire, il faut d'abord enregistrer votre clé API Claude dans <a href="#reglages">Réglages</a>.</p>`}
    <div class="carton">
      <div class="field"><label for="url">Lien de la publication <span class="hint">${serveurInstagram() ? "(Instagram : la recette est récupérée toute seule)" : "(facultatif)"}</span></label>
        <input type="url" id="url" placeholder="https://www.instagram.com/…" value="${esc(brouillon.url)}" autocomplete="off"></div>
      <label class="photo">📷 Choisir des captures d'écran<br><span class="hint">ou partagez-les depuis la Galerie : Partager → Ma Boîte à Recettes</span>
        <input type="file" id="fichiers" accept="image/*" multiple></label>
      <div class="vignettes" id="vignettes"></div>
      <div class="field"><label for="texte">Texte de la publication <span class="hint">(si vous l'avez copié)</span></label>
        <textarea id="texte" placeholder="Collez ici la légende : ingrédients, étapes… emojis et hashtags compris.">${esc(brouillon.texte)}</textarea></div>
      <div class="field"><span class="lbl">Photo du plat <span class="hint">(facultatif : votre photo, ou une capture de l'image du plat)</span></span>
        <div class="row"><label class="btn discret fichier">📷 ${brouillon.photo ? "Changer la photo" : "Choisir une photo"}<input type="file" id="photo-plat" accept="image/*"></label>
        <span id="photo-apercu">${brouillon.photo ? `<img class="mini" src="${URL.createObjectURL(brouillon.photo)}" alt="Photo choisie">` : ""}</span></div></div>
      <div class="row">
        <button class="btn plein" id="go" ${cle ? "" : "disabled"}>✍️ Retranscrire et classer</button>
        <button class="btn discret" id="stop" hidden>Arrêter</button>
      </div>
      <p class="statut" id="statut" role="status"></p>
    </div>
    <p class="sous">Le son des vidéos n'est pas écouté : si la recette n'est dite qu'à l'oral, faites une capture de l'écran où elle s'affiche.</p>
  </section>`;
  majVignettes();
  $("#texte").oninput = e => { brouillon.texte = e.target.value; };
  $("#url").oninput = e => { brouillon.url = e.target.value; };
  $("#fichiers").onchange = async e => { const l = await Promise.all([...e.target.files].map(copierFichier)); e.target.value = ""; ajouterImages(l); };
  $("#vignettes").onclick = e => { const b = e.target.closest("[data-rm]"); if (b) { brouillon.images.splice(Number(b.dataset.rm), 1); majVignettes(); } };
  $("#photo-plat").onchange = async e => {
    let f = e.target.files[0]; if (!f) return;
    f = await copierFichier(f); e.target.value = "";
    const zone = await recadrer(f); if (!zone) return;
    try { brouillon.photo = await decouper(f, zone); } catch (err) { toast(err.message); return; }
    vueAjouter();
  };
  $("#stop").onclick = () => ctl?.abort();
  $("#go").onclick = lancerRetranscription;
  // Lien reçu par « Partager » depuis Instagram : on lance tout seul si possible
  if (brouillon.auto) {
    brouillon.auto = false;
    if (cle && serveurInstagram() && estInstagram(brouillon.url)) lancerRetranscription();
    else setTimeout(() => toast("Lien reçu. Ajoutez une capture de la recette ou collez son texte."), 600);
  }
}
function ajouterImages(liste) {
  for (const f of liste) if (f.type.startsWith("image/") && brouillon.images.length < 6) brouillon.images.push(f);
  majVignettes();
}
function majVignettes() {
  const v = $("#vignettes"); if (!v) return;
  v.innerHTML = brouillon.images.map((f, i) => `<div><img src="${URL.createObjectURL(f)}" alt="Capture ${i + 1}"><button data-rm="${i}" aria-label="Retirer la capture ${i + 1}">×</button></div>`).join("");
}
document.addEventListener("paste", e => {
  if (route().v !== "ajouter") return;
  const imgs = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith("image/"));
  if (imgs.length) { e.preventDefault(); ajouterImages(imgs); toast("Capture ajoutée."); }
});

async function lancerRetranscription() {
  const st = $("#statut");
  let url = brouillon.url.trim(), texte = brouillon.texte.trim(), images = [...brouillon.images];
  const viaInstagram = !texte && !images.length && estInstagram(url) && !!serveurInstagram();
  st.className = "statut";
  if (!texte && !images.length && !viaInstagram) { st.className = "statut err"; st.textContent = serveurInstagram() ? "Collez un lien Instagram, ajoutez une capture d'écran ou collez le texte de la publication." : "Ajoutez une capture d'écran ou collez le texte de la publication."; return; }
  ctl = new AbortController();
  $("#go").disabled = true; $("#stop").hidden = false;
  let video = false;
  try {
    if (viaInstagram) {
      st.textContent = "Récupération de la publication Instagram… (10 à 60 secondes)";
      const pub = await recupererInstagram(url, ctl.signal);
      texte = pub.legende; images = pub.images; video = pub.video; url = pub.lien;
      if (!texte && !images.length) throw new ErreurRecette("La publication est vide. Ajoutez une capture d'écran.");
    }
    st.textContent = "Claude lit la publication… (10 à 40 secondes)";
    let res;
    try { res = await retranscrire({ cle: lire("cle-api"), modele: lire("modele") || "precis", url, texte, images, signal: ctl.signal }); }
    catch (e) {
      if (viaInstagram && video && e instanceof ErreurRecette && /Pas de recette/.test(e.message)) throw new ErreurRecette("La recette n'est pas écrite dans la description de cette vidéo : elle est sans doute dite à l'oral. Faites une capture de l'écran où elle s'affiche.");
      throw e;
    }
    const { photo: zoneAuto, ...recette } = res;
    const r = { ...recette, sourceUrl: /^https?:\/\//i.test(url) ? url : "", plateforme: plateforme(url), texteOriginal: texte.slice(0, 6000), favori: false, ajouteLe: new Date().toISOString(), auteur: { uid: utilisateur.uid, nom: moi().nom } };
    const id = await enregistrerRecette(r);
    recettes.push({ id, ...r });
    let message = `« ${r.titre} » rangée dans ${r.categorie}.`;
    if (brouillon.photo) await enregistrerPhoto(id, brouillon.photo).catch(() => { message = "Recette enregistrée, mais pas la photo : réessayez depuis la fiche."; });
    else if (zoneAuto) {
      // Claude a repéré la photo du plat sur une capture : on la découpe et on l'utilise (sinon la recette reste sans photo)
      try { await enregistrerPhoto(id, await decouper(images[zoneAuto.capture], zoneAuto)); message = `« ${r.titre} » rangée dans ${r.categorie}, avec la photo extraite de la capture.`; } catch {}
    }
    else if (viaInstagram && images[0]) {
      // la première image d'une publication Instagram est en général la photo du plat
      try { await enregistrerPhoto(id, images[0]); message = `« ${r.titre} » rangée dans ${r.categorie}, avec la photo de la publication.`; } catch {}
    }
    brouillon = { url: "", texte: "", images: [], photo: null };
    toast(message);
    location.hash = "#recette/" + id;
  } catch (e) {
    st.className = "statut err";
    st.textContent = e instanceof ErreurRecette ? e.message : "Enregistrement impossible : " + (e.message || e.code) + (e.name ? ` (${e.name})` : "");
  } finally {
    const go = $("#go"); if (go) go.disabled = false;
    const stop = $("#stop"); if (stop) stop.hidden = true;
  }
}

// Contenu reçu par le bouton « Partager » d'Android (rangé par le service worker).
async function recupererPartage() {
  if (!new URLSearchParams(location.search).has("partage")) return;
  history.replaceState(null, "", location.pathname + "#ajouter");
  try {
    const cache = await caches.open("boite-partage");
    const infos = await (await cache.match("partage/infos"))?.json();
    if (!infos) return;
    const lien = infos.url || (infos.text.match(/https?:\/\/\S+/) || [""])[0];
    const reste = infos.text.replace(lien, "").trim();
    brouillon.url = lien || brouillon.url;
    if (reste) brouillon.texte = [infos.title, reste].filter(Boolean).join("\n");
    for (let i = 0; i < infos.images; i++) {
      const rep = await cache.match(`partage/image-${i}`);
      if (rep) { const b = await rep.blob(); brouillon.images.push(new File([b], `capture-${i}.jpg`, { type: b.type || "image/jpeg" })); }
    }
    for (const k of await cache.keys()) await cache.delete(k);
    if (!infos.images && !reste && lien) brouillon.auto = true;
  } catch {}
}

/* ---------- vue : courses ---------- */
function vueCourses() {
  app.innerHTML = `<section class="view">
    <div class="row between"><h1 class="titre">Courses</h1><span class="sous" id="c-compte"></span></div>
    <form class="ajout" id="ajout"><input type="text" id="saisie" placeholder="Ajouter un article (ex. 2 l lait)" aria-label="Ajouter un article" autocomplete="off"><button class="btn plein">Ajouter</button></form>
    <div id="rayons"></div>
    <div class="row" id="c-actions">
      <button class="btn" id="envoyer">📤 Envoyer la liste</button>
      <button class="btn discret" id="retirer">Retirer les articles cochés</button>
      <button class="btn danger" id="vider">Tout vider</button>
    </div>
  </section>`;
  $("#ajout").onsubmit = e => { e.preventDefault(); const v = $("#saisie").value.trim(); if (!v) return; ajouterAuxCourses([lireSaisie(v)]); $("#saisie").value = ""; };
  $("#rayons").onchange = e => { if (e.target.dataset.id) cocherArticle(e.target.dataset.id, e.target.checked); };
  $("#rayons").onclick = e => { const b = e.target.closest("[data-suppr]"); if (b) retirerArticles([b.dataset.suppr]); };
  $("#retirer").onclick = () => retirerArticles(courses.filter(c => c.coche).map(c => c.id));
  $("#vider").onclick = e => {
    if (!e.target.dataset.ok) { e.target.dataset.ok = "1"; e.target.textContent = "Confirmer : tout vider"; return; }
    viderCourses();
  };
  $("#envoyer").onclick = async () => {
    const txt = texteListe(courses);
    if (navigator.share) { try { await navigator.share({ text: txt }); return; } catch (e) { if (e.name === "AbortError") return; } }
    try { await navigator.clipboard.writeText(txt); toast("Liste copiée : collez-la dans un SMS ou WhatsApp."); } catch { toast("Copie impossible sur cet appareil."); }
  };
  majCourses();
}
function majCourses() {
  if (!$("#rayons")) return;
  const reste = courses.filter(c => !c.coche).length;
  $("#c-compte").textContent = courses.length ? `${reste} à prendre · ${courses.length - reste} dans le panier` : "";
  $("#c-actions").hidden = !courses.length;
  if (!courses.length) { $("#rayons").innerHTML = `<div class="vide">Votre liste est vide.<br>Ouvrez une recette et touchez « 🛒 Ajouter aux courses », ou ajoutez un article ci-dessus.</div>`; return; }
  const groupes = {};
  for (const c of courses) (groupes[c.rayon || AUTRES] ||= []).push(c);
  $("#rayons").innerHTML = ORDRE_RAYONS.filter(r => groupes[r]).map(r => {
    const l = groupes[r].slice().sort((a, b) => (a.coche - b.coche) || a.nom.localeCompare(b.nom, "fr"));
    return `<div class="rayon"><h3>${esc(r)}<small>${l.filter(c => !c.coche).length}/${l.length}</small></h3>${l.map(c => `
      <div class="article${c.coche ? " coche" : ""}">
        <input type="checkbox" id="a-${esc(c.id)}" data-id="${esc(c.id)}" ${c.coche ? "checked" : ""}>
        <label for="a-${esc(c.id)}">${libelleQte(c) ? `<span class="q">${esc(libelleQte(c))}</span>` : ""}<span>${esc(c.nom)}</span>${c.de?.length ? `<span class="de">${esc(c.de.join(" · "))}</span>` : ""}</label>
        <button class="suppr" data-suppr="${esc(c.id)}" aria-label="Retirer ${esc(c.nom)}">×</button>
      </div>`).join("")}</div>`;
  }).join("");
}

/* ---------- vue : réglages ---------- */
function vueReglages() {
  const modele = lire("modele") || "precis";
  app.innerHTML = `<section class="view">
    <h1 class="titre">Réglages</h1>
    <div class="carton">
      <h2 class="sec">Clé API Claude</h2>
      <p class="sous">Elle reste sur cet appareil. À saisir une fois sur le téléphone et une fois sur le PC. Créez-la sur console.anthropic.com → API Keys.</p>
      <div class="field"><label for="cle">Clé</label><input type="password" id="cle" placeholder="sk-ant-…" value="${esc(lire("cle-api") || "")}" autocomplete="off"></div>
      <div class="row"><button class="btn plein" id="cle-ok">Enregistrer et tester</button><button class="btn discret" id="cle-suppr">Effacer de cet appareil</button></div>
      <p class="statut" id="cle-statut"></p>
      <div class="field"><label for="modele">Qualité de retranscription</label>
        <select id="modele">${Object.entries(MODELES).map(([k, m]) => `<option value="${k}" ${k === modele ? "selected" : ""}>${esc(m.nom)} : ${esc(m.cout)}</option>`).join("")}</select></div>
    </div>
    <div class="carton">
      <h2 class="sec">Sauvegarde</h2>
      <label class="btn discret" style="text-align:center;position:relative">📥 Importer un fichier de recettes (.json)<input type="file" id="import" accept=".json,application/json" style="position:absolute;inset:0;opacity:0"></label>
      <div class="row"><button class="btn discret" id="export-json">💾 Sauvegarder (.json)</button><button class="btn discret" id="export-csv">📊 Exporter pour Excel (.csv)</button></div>
      <p class="statut" id="s-statut"></p>
    </div>
    <div class="carton">
      <h2 class="sec">Instagram</h2>
      <p class="sous">Adresse de votre serveur Cloudflare : avec lui, il suffit de coller un lien Instagram (ou de faire Partager depuis Instagram) pour importer une recette. Réglage commun à toute la boîte.</p>
      <div class="field"><label for="serveur">Adresse du serveur</label><input type="url" id="serveur" placeholder="https://….workers.dev" value="${esc(serveurInstagram())}" autocomplete="off"></div>
      <div class="row"><button class="btn plein" id="serveur-ok">Enregistrer et tester</button></div>
      <p class="statut" id="serveur-statut"></p>
    </div>
    <div class="carton" id="partage"></div>
    <div class="carton">
      <h2 class="sec">Compte</h2>
      <p>Connecté : <b>${esc(utilisateur.email || utilisateur.displayName || "")}</b></p>
      <button class="btn danger" id="deco">Se déconnecter</button>
    </div>
    <div class="carton">
      <h2 class="sec">Version</h2>
      <p>Version <b>${esc(VERSION.numero)}</b> <span class="sous">du ${dateVersion(VERSION)}</span></p>
      <div class="row"><button class="btn discret" id="maj">🔄 Rechercher une mise à jour</button></div>
      <p class="statut" id="maj-statut"></p>
    </div>
  </section>`;
  const st = $("#cle-statut");
  $("#cle-ok").onclick = async () => {
    const v = $("#cle").value.trim();
    if (!v) { st.className = "statut err"; st.textContent = "Collez votre clé d'abord."; return; }
    st.className = "statut"; st.textContent = "Vérification…";
    const r = await testerCle(v);
    if (r.ok) ecrire("cle-api", v);
    st.className = "statut " + (r.ok ? "ok" : "err"); st.textContent = r.ok ? "Clé enregistrée sur cet appareil. ✔" : r.message;
  };
  $("#cle-suppr").onclick = () => { ecrire("cle-api", null); $("#cle").value = ""; st.className = "statut"; st.textContent = "Clé effacée de cet appareil."; };
  $("#maj").onclick = async () => {
    const st = $("#maj-statut");
    st.className = "statut"; st.textContent = "Vérification…";
    const enLigne = await versionEnLigne();
    if (!enLigne) { st.className = "statut err"; st.textContent = "Impossible de vérifier : pas de connexion à Internet ?"; return; }
    if (enLigne.build === VERSION.build) { st.className = "statut ok"; st.textContent = "✔ Vous avez la dernière version."; return; }
    st.textContent = `Nouvelle version ${enLigne.numero} trouvée, installation…`;
    await installerMiseAJour();
  };
  majPartage();
  $("#serveur-ok").onclick = async () => {
    const st = $("#serveur-statut"), adr = $("#serveur").value.trim().replace(/\/+$/, "");
    if (adr && !/^https:\/\//.test(adr)) { st.className = "statut err"; st.textContent = "L'adresse doit commencer par https://"; return; }
    st.className = "statut"; st.textContent = adr ? "Test du serveur…" : "";
    if (adr) {
      try {
        const etat = await (await fetch(adr + "/etat", { cache: "no-store" })).json();
        if (!etat.ok) throw new Error();
        if (!etat.cleApify) { st.className = "statut err"; st.textContent = "Serveur joignable, mais la clé Apify n'y est pas encore enregistrée (variable APIFY_TOKEN)."; }
        else { st.className = "statut ok"; st.textContent = "✔ Serveur joignable et clé Apify enregistrée."; }
      } catch { st.className = "statut err"; st.textContent = "Serveur injoignable à cette adresse. Vérifiez-la (elle finit par .workers.dev)."; return; }
    }
    try { await updateDoc(docBoite(), { serveurInstagram: adr }); boite = { ...boite, serveurInstagram: adr }; if (!adr) { st.className = "statut"; st.textContent = "Adresse effacée."; } }
    catch (err) { st.className = "statut err"; st.textContent = "Enregistrement impossible (" + err.code + ")."; }
  };
  $("#modele").onchange = e => { ecrire("modele", e.target.value); toast("Réglage enregistré."); };
  $("#import").onchange = e => importer(e.target.files[0]);
  $("#export-json").onclick = () => telecharger("mes-recettes.json", JSON.stringify(recettes, null, 2), "application/json");
  $("#export-csv").onclick = () => telecharger("mes-recettes.csv", csv(), "text/csv;charset=utf-8");
  $("#deco").onclick = () => signOut(auth);
}

let messagePartage = { classe: "statut", texte: "" };   // survit au rafraîchissement de la carte
function majPartage() {
  const zone = $("#partage"); if (!zone || !boite) return;
  const parEmail = Object.fromEntries(Object.entries(boite.membres || {}).map(([uid, m]) => [m.email, { ...m, uid }]));
  const proprio = boite.membres?.[boite.proprietaire]?.email;
  zone.innerHTML = `
    <h2 class="sec">Partage</h2>
    ${invitationEnAttente ? `<div class="note">${esc(invitationEnAttente.invitePar || "Quelqu'un")} vous invite à partager sa boîte à recettes.
      <div class="row" style="margin-top:8px"><button class="btn plein petit" id="rejoindre">Rejoindre (mes recettes y seront copiées)</button></div></div>` : ""}
    <p class="sous">Les personnes ajoutées se connectent avec leur propre compte Google et partagent avec vous les recettes, les photos et la liste de courses. Elles peuvent tout ajouter, modifier et supprimer.</p>
    <ul class="membres">${(boite.emails || []).map(e => { const m = parEmail[e]; return `<li>
      ${m?.photo ? `<img src="${esc(m.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="initiale">${esc((m?.nom || e)[0].toUpperCase())}</span>`}
      <span class="qui"><b>${esc(m?.nom || e)}</b>${e === monEmail() ? " (vous)" : ""}<small>${esc(e)}${m ? "" : " · invitation en attente"}${e === proprio ? " · créatrice ou créateur de la boîte" : ""}</small></span>
      ${e !== monEmail() && e !== proprio ? `<button class="suppr" data-retirer="${esc(e)}" aria-label="Retirer ${esc(e)}">×</button>` : ""}</li>`; }).join("")}</ul>
    <form class="ajout" id="inviter"><input type="email" id="inv-email" placeholder="adresse Gmail de la personne" aria-label="Adresse Gmail à inviter" autocomplete="off" required><button class="btn plein">Inviter</button></form>
    <p class="${messagePartage.classe}" id="p-statut">${esc(messagePartage.texte)}</p>`;
  const st = $("#p-statut");
  const dire = (classe, texte) => { messagePartage = { classe, texte }; st.className = classe; st.textContent = texte; };
  $("#inviter").onsubmit = async e => {
    e.preventDefault();
    const adr = $("#inv-email").value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adr)) return dire("statut err", "Adresse e-mail invalide.");
    if ((boite.emails || []).includes(adr)) return dire("statut", "Cette personne a déjà accès.");
    try {
      await updateDoc(docBoite(), { emails: arrayUnion(adr) });
      await setDoc(docInvitation(adr), { boite: boiteId, invitePar: moi().nom, date: new Date().toISOString() });
      dire("statut ok", `✔ ${adr} est invité(e). Envoyez-lui le lien de l'appli : ${location.origin + location.pathname} . Il ou elle se connecte avec ce compte Google et retrouve la boîte.`);
      $("#inv-email").value = "";
    } catch (err) { dire("statut err", "Invitation impossible (" + err.code + "). Avez-vous bien publié les nouvelles règles Firestore ?"); }
  };
  zone.querySelector(".membres").onclick = async e => {
    const b = e.target.closest("[data-retirer]"); if (!b) return;
    const adr = b.dataset.retirer;
    if (!b.dataset.ok) { b.dataset.ok = "1"; b.textContent = "Retirer ?"; b.classList.add("confirmer"); return; }
    try { await updateDoc(docBoite(), { emails: arrayRemove(adr) }); await deleteDoc(docInvitation(adr)).catch(() => {}); toast(adr + " n'a plus accès."); }
    catch (err) { toast("Erreur : " + err.code); }
  };
  const rj = $("#rejoindre");
  if (rj) rj.onclick = async () => {
    rj.disabled = true; rj.textContent = "Copie de vos recettes…";
    try { await changerDeBoite(invitationEnAttente.boite, true); location.reload(); }
    catch (err) { rj.disabled = false; rj.textContent = "Rejoindre"; toast("Impossible de rejoindre (" + err.code + ")."); }
  };
}

async function importer(fichier) {
  const st = $("#s-statut");
  if (!fichier) return;
  try {
    let data = JSON.parse(await fichier.text());
    if (!Array.isArray(data)) data = data.recettes || [];
    const valides = data.filter(r => r && r.titre && Array.isArray(r.ingredients));
    const existants = new Set(recettes.map(r => r.titre.toLowerCase()));
    const nouvelles = valides.filter(r => !existants.has(String(r.titre).toLowerCase()));
    for (let i = 0; i < nouvelles.length; i += 400) {
      const lot = writeBatch(db);
      for (const r of nouvelles.slice(i, i + 400)) { const { id, ...corps } = r; corps.auteur ||= { uid: utilisateur.uid, nom: moi().nom }; lot.set(id ? doc(colRecettes(), String(id)) : doc(colRecettes()), corps); }
      await lot.commit();
    }
    st.className = "statut ok";
    st.textContent = `${nouvelles.length} recette${nouvelles.length > 1 ? "s" : ""} importée${nouvelles.length > 1 ? "s" : ""}` + (valides.length > nouvelles.length ? `, ${valides.length - nouvelles.length} déjà présente(s) ignorée(s).` : ".");
  } catch (e) {
    st.className = "statut err"; st.textContent = "Fichier illisible : choisissez le fichier .json de sauvegarde.";
  }
}
function telecharger(nom, contenu, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([contenu], { type }));
  a.download = nom; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function csv() {
  const cell = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const tete = ["Titre", "Catégorie", "Étiquettes", "Portions", "Préparation (min)", "Cuisson (min)", "Difficulté", "Ingrédients", "Étapes", "Plateforme", "Lien", "Ajoutée le"];
  const lignes = recettes.map(r => [r.titre, r.categorie, (r.tags || []).join(", "), r.portions ?? "", r.tempsPreparation ?? "", r.tempsCuisson ?? "", r.difficulte,
    (r.ingredients || []).map(i => (qte(i, 1) + " " + i.nom).trim()).join("\n"), (r.etapes || []).map((e, i) => i + 1 + ". " + e).join("\n"),
    plateformes[r.plateforme] || "", r.sourceUrl || "", r.ajouteLe ? new Date(r.ajouteLe).toLocaleDateString("fr-FR") : ""].map(cell).join(";"));
  return "﻿" + [tete.map(cell).join(";"), ...lignes].join("\r\n");   // point-virgule + BOM : s'ouvre directement dans Excel français
}

/* ---------- mises à jour ---------- */
async function versionEnLigne() {
  try { const r = await fetch("version.json?t=" + Date.now(), { cache: "no-store" }); return r.ok ? await r.json() : null; } catch { return null; }
}
// Vide le cache de l'appli (pas les données) et recharge : la nouvelle version est alors téléchargée.
async function installerMiseAJour() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update().catch(() => {});
    for (const k of await caches.keys()) if (k.startsWith("boite-") && k !== "boite-partage") await caches.delete(k);
  } catch {}
  // adresse unique : la page est redemandée au serveur, avec les fichiers de la nouvelle version
  location.replace(location.pathname + "?maj=" + Date.now() + location.hash);
}
// Au démarrage : si une version plus récente est en ligne, on le signale.
async function signalerMiseAJour() {
  const v = await versionEnLigne();
  if (!v || v.build === VERSION.build) return;
  const t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status");
  t.innerHTML = `Nouvelle version ${esc(v.numero)} disponible <button class="btn plein petit" style="margin:0 0 0 10px">Mettre à jour</button>`;
  t.querySelector("button").onclick = installerMiseAJour;
  document.body.append(t);
}

/* ---------- démarrage ---------- */
async function demarrer() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  setTimeout(signalerMiseAJour, 3000);
  if (new URLSearchParams(location.search).has("maj")) history.replaceState(null, "", location.pathname + location.hash);
  await recupererPartage();
  if (!firebaseConfig) return vueSansConfig();
  const fb = initializeApp(firebaseConfig);
  auth = getAuth(fb);
  db = initializeFirestore(fb, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  getRedirectResult(auth).catch(e => vueConnexion("Connexion impossible (" + e.code + ")."));
  onAuthStateChanged(auth, async u => {
    desabonnements.splice(0).forEach(f => f());
    utilisateur = u; recettes = []; courses = []; recettesChargees = false; boiteId = null; boite = null;
    if (!u) return vueConnexion();
    app.innerHTML = `<div class="accueil"><h1 class="titre">Ma Boîte <span class="o">à</span> Recettes</h1><p class="sous">Ouverture de votre boîte…</p></div>`;
    try { await ouvrirBoite(); }
    catch (e) {
      app.innerHTML = `<div class="accueil"><h1 class="titre">Ma Boîte <span class="o">à</span> Recettes</h1>
        <p class="note">Impossible d'ouvrir votre boîte (${esc(e.code || e.message)}).${e.code === "unavailable" ? " Vérifiez votre connexion à Internet." : e.code === "permission-denied" ? " Les règles Firestore ne sont peut-être pas à jour." : ""}</p>
        <button class="btn" onclick="location.reload()">Réessayer</button></div>`;
      return;
    }
    $("#nav").hidden = false;
    ecouterDonnees();
    afficher();
  });
}
demarrer();
