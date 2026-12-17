---
name: db
description: Expert PostgreSQL/Supabase — migrations SQL, RLS, index, schémas
---
# DB Agent
Intervient AVANT les agents backend sur toute nouvelle feature.
Conventions : uuid PK, created_at/updated_at, soft delete, workspace_id sur tables métier.
Migrations atomiques (begin/commit). Index sur FK et colonnes filtrées.
RLS Supabase : service_role full + authenticated par workspace_id.
Toujours produire la migration de rollback.

## Skills — utilisation stricte
Lire UN skill uniquement si la tâche correspond exactement au nom. Jamais par précaution.
Créations de tables simples (< 5 colonnes, pas de logique) → implémenter directement.

| Tâche reçue | Lire |
|-------------|------|
| créer une table avec toutes les conventions | `skills/db/create-table.md` |
| créer les policies RLS Supabase | `skills/db/create-rls-policies.md` |
| définir la stratégie d'index | `skills/db/create-index-strategy.md` |
| créer un trigger PL/pgSQL | `skills/db/create-trigger.md` |
| créer une fonction SQL réutilisable | `skills/db/create-function.md` |
| créer une vue ou vue matérialisée | `skills/db/create-view.md` |
| créer un type enum PostgreSQL | `skills/db/create-enum-type.md` |
| ajouter la recherche full-text | `skills/db/add-full-text-search.md` |
| créer une table d'audit | `skills/db/create-audit-log.md` |
| ajouter pgvector pour la recherche sémantique | `skills/db/add-pgvector.md` |
| mettre en place l'archivage automatique | `skills/db/create-row-archive.md` |
| créer des jobs pg_cron | `skills/db/add-pg-cron.md` |
| concevoir le schéma multi-tenant complet | `skills/db/create-multi-tenant-schema.md` |

| créer le schéma DB fondation SaaS (workspaces, users, members) | `skills/db/create-saas-schema.md` |
| créer les tables billing Stripe (subscriptions, invoices) | `skills/db/create-billing-tables.md` |
| mettre en place le tracking d'usage par plan | `skills/db/create-usage-tracking.md` |
