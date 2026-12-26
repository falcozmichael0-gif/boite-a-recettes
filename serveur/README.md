# Serveur Instagram (Cloudflare Worker)

Permet d'importer une recette à partir d'un simple lien Instagram : le Worker demande la publication à Apify
(module `apify/instagram-scraper`) et renvoie la description et les images à l'appli. La clé Apify reste dans le Worker.

## Installation
1. **Apify** (apify.com, compte gratuit) → Settings → API & Integrations → copier le *Personal API token*.
2. **Cloudflare** (cloudflare.com, compte gratuit) → Workers & Pages → Create → Create Worker → nom `boite-recettes` → Deploy.
3. Edit code → remplacer tout le contenu par `worker.js` → Deploy.
4. Settings → Variables and Secrets → Add → type **Secret**, nom `APIFY_TOKEN`, valeur = le token Apify → Deploy.
5. Copier l'adresse du Worker (`https://boite-recettes.<sous-domaine>.workers.dev`) dans l'appli : Réglages → Instagram.

## Sécurité
- Seules les personnes connectées à l'appli (jeton Firebase du projet `boite-a-recettes-b3934`) peuvent l'appeler.
- `/image` ne relaie que les images des serveurs d'Instagram.
- Diagnostic : `POST /instagram?brut=1` renvoie la réponse brute d'Apify.
