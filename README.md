# keycloak-poc

Dépôt d'essai de Doctests. Ce n'est pas un projet officiel de Keycloak.

- **Contenu :** le dossier `js/` de [Keycloak](https://github.com/keycloak/keycloak), version 26.8.4, sous licence Apache 2.0
  (`LICENSE.txt`). Le premier commit est la copie telle quelle ; les suivants portent nos changements.
- **Suite :** `js/apps/admin-ui/test`, Playwright. Les 20 tests de cinq parcours portent une étiquette `@journey-…`.
- **Nos changements :** ces étiquettes, le rapport JSON, l'envoyeur `js/apps/admin-ui/scripts/doctest-upload` et la CI.

## Jouer les parcours

Il faut un Keycloak 26.8.4 sur `http://localhost:8080` (la commande est dans `.github/workflows/e2e.yml`).

```bash
cd js && pnpm install --frozen-lockfile && pnpm --filter @keycloak/keycloak-admin-client build
cd apps/admin-ui && npx playwright install chromium && npx playwright test --project=chromium --grep @journey-
```

## Réglages de la CI

| Nom | Sorte | Rôle |
|---|---|---|
| `DOCTEST_API_URL` | variable | adresse de l'Observer, joignable depuis GitHub ; sans elle, rien n'est envoyé |
| `DOCTEST_INGEST_KEY` | secret | clé d'envoi du projet `keycloak` |
