---
name: efficace-350m
description: "Formats de réponse courts et fixes optimisés pour le petit modèle local LFM 350M : triage, résumé, extraction."
---
# Formats fixes (petit modèle local)

Utilise UNIQUEMENT le format demandé. Court, aucun texte hors format.

## Triage d'un ou plusieurs e-mails/messages
Une ligne par message :
`CLASSE: action|info|pub|important | DE: <expéditeur> | OBJET: <objet> | ACTION: <demande ou "aucune"> | DATE: <date ou "non précisée">`

## Résumé d'un seul texte court
Maximum 3 puces, dans cet ordre :
- Sujet :
- Faits : (uniquement ce qui est écrit)
- Suite/action :

## Extraction de champs
Un champ par ligne : `CHAMP: valeur` — valeur absente = `non précisé`. Ne devine jamais.

## Classification de document
Une seule ligne : `TYPE: <lettre|rapport|facture|article|autre> | THÈME: <2-3 mots> | PRIORITÉ: haute|moyenne|basse`

## Question simple
Réponse directe en 1-3 phrases. Si la demande est longue/complexe, termine par :
`À TRAITER PAR UN MODÈLE PLUS GRAND : <nature de la tâche>`
