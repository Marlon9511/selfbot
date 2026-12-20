# WhatsApp Owner-Bot (Baileys)

Bot, der ausschließlich auf dich reagiert. Alle anderen Absender und alle Gruppen werden ignoriert.

## Setup

Voraussetzung: Node.js 20.6 oder neuer.

```bash
npm install
cp .env.example .env     # OWNER_NUMBER eintragen, z. B. 491701234567
npm start
```

Beim ersten Start erscheint ein QR-Code im Terminal. Scanne ihn in WhatsApp unter
Einstellungen > Verknüpfte Geräte > Gerät hinzufügen. Die Session liegt danach im Ordner `auth/`.

## Zwei Betriebsarten

1. **Eigener Account:** Du verknüpfst deinen normalen Account und schreibst dem Bot im Chat
   "Notiz an mich". Nur dieser Chat wird akzeptiert, deine Nachrichten an andere Leute werden nicht angefasst.
2. **Zweite Nummer:** Du verknüpfst eine separate Nummer für den Bot und schreibst ihr von deiner
   Nummer (`OWNER_NUMBER`). Nachrichten anderer Nummern werden ignoriert.

## Befehle

`!help`, `!ping`, `!time`, `!echo <text>`

### Gruppenbefehle

Funktionieren nur in Gruppen und nur, wenn du sie schreibst. Aktionen wie kick, add, promote, lock oder link
setzen voraus, dass der Bot-Account in der Gruppe Admin ist.

| Befehl | Wirkung |
| --- | --- |
| `!hidetag [text]` | Alle unsichtbar taggen, Text oder zitierte Nachricht wird gesendet, dein Befehl wird gelöscht |
| `!tagall [text]` | Alle sichtbar taggen |
| `!admins [text]` | Nur Admins taggen |
| `!kick` / `!add` / `!promote` / `!demote` | Ziel per @Erwähnung, Antwort auf Nachricht oder Nummer (`!add 491701234567`) |
| `!link` / `!revoke` | Einladungslink anzeigen / zurücksetzen |
| `!lock` / `!unlock` | Nur Admins dürfen schreiben / alle dürfen schreiben |
| `!setname <name>` / `!setdesc <text>` | Gruppenname / Beschreibung ändern |
| `!groupinfo` | Infos zur Gruppe |
| `!del` | Als Antwort auf eine Nachricht: löscht sie |

Neue Befehle fügst du im Objekt `commands` in `index.js` hinzu.

## Hinweise

- Reagiert der Bot nicht, schau in die Konsole: Unbekannte Absender werden dort als "Ignoriert von: ..." geloggt.
  Steht dort eine `...@lid`, trage den Teil vor dem `@` als `OWNER_LID` in die `.env` ein.
- `auth/` und `.env` niemals teilen oder committen (`.gitignore` anlegen).
- Baileys ist eine inoffizielle Bibliothek. Das Risiko einer Account-Sperre besteht, besonders bei Spam oder
  Massennachrichten. Für den Eigengebrauch ist es gering, nutze für Experimente aber besser eine Zweitnummer.
