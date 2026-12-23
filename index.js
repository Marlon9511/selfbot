import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { createSession } from './session.js'
import { startTelegram } from './telegram.js'

// ---------- Konfiguration (hier fest eintragen) ----------
const CONFIG = {
  TELEGRAM_TOKEN: '9216583507:AAEew6GbkA8nw4ZTiHVIFvUKL6g3MEnXcps', // 
  ADMIN_ID: '8598584607', // deine Telegram-ID (zeigt dir der Bot mit /help)
  ALLOWED: [], // optional: nur diese Telegram-IDs dürfen den Bot nutzen, z. B. ['123456789']. Leer = alle
  MAX_PER_USER: 1, // Sessions pro Nutzer (Admin: unbegrenzt)
  MAX_TOTAL: 10, // Sessions insgesamt
}

process.on('unhandledRejection', (err) => console.error('Unbehandelter Fehler:', err?.message || err))

const PREFIX = process.env.BOT_PREFIX || '!'
const ROOT = 'sessions'
const META_FILE = path.join(ROOT, 'index.json')
mkdirSync(ROOT, { recursive: true })

// Verzeichnis aller Sessions: { id, phone, tg (Telegram-Besitzer), chat, linked }
let meta = []
try {
  if (existsSync(META_FILE)) meta = JSON.parse(readFileSync(META_FILE, 'utf8'))
} catch (err) {
  console.error('sessions/index.json konnte nicht gelesen werden:', err.message)
}
const saveMeta = () => writeFileSync(META_FILE, JSON.stringify(meta, null, 2))

const live = new Map() // id -> laufende Session
let telegram = null
const say = (chat, text) => chat && telegram?.send(chat, text)

// Schnittstelle für !newsession in WhatsApp: Sessions, die dort erstellt werden, kommen hier in
// sessions/index.json und starten dadurch nach jedem Neustart automatisch wieder.
const registry = {
  // wird aufgerufen, sobald eine per !newsession erstellte Session verbunden ist
  add: ({ id, phone, parent, android }, session) => {
    live.set(id, session)
    const known = meta.find((m) => m.id === id)
    if (known) {
      known.phone = phone
      known.linked = true
      known.android = !!android
    } else {
      const admin = String(CONFIG.ADMIN_ID || '')
      meta.push({ id, phone, tg: admin, chat: admin, parent, android: !!android, created: new Date().toISOString(), linked: true })
    }
    saveMeta()
    console.log(`💾 Session ${id} (+${phone}) gespeichert, startet nach einem Neustart automatisch.`)
  },
  // Eintrag entfernen (Kopplung abgebrochen oder in WhatsApp abgemeldet), Ordner löscht der Aufrufer
  drop: (id) => {
    live.delete(id)
    meta = meta.filter((m) => m.id !== id)
    saveMeta()
  },
  // nur Sessions, die von der Session `parent` aus erstellt wurden
  list: (parent) => manager.list().filter((m) => m.parent === parent),
  remove: (id) => remove(id),
}

function launch(entry) {
  const session = createSession({
    id: entry.id,
    dir: path.join(ROOT, entry.id),
    phone: entry.phone,
    registry,
    android: !!entry.android,
    onEvent: (type, data) => {
      if (type === 'pairing') {
        say(
          entry.chat,
          [
            `🔑 Dein Kopplungscode für <b>+${entry.phone}</b>:`,
            '',
            `<code>${data.code}</code>`,
            '',
            'WhatsApp → Einstellungen → Verknüpfte Geräte → Gerät verknüpfen → <b>Stattdessen mit Telefonnummer verknüpfen</b> und den Code eingeben.',
            'Der Code läuft nach wenigen Minuten ab.',
          ].join('\n')
        )
      } else if (type === 'open') {
        if (!entry.linked) {
          entry.linked = true
          saveMeta()
          say(
            entry.chat,
            `✅ Verbunden als <b>+${data.number}</b>. Du bist Besitzer dieser Session.\nSchreibe <code>${PREFIX}help</code> in einen WhatsApp-Chat.`
          )
        }
      } else if (type === 'logout') {
        say(entry.chat, `🚪 Session <code>${entry.id}</code> wurde in WhatsApp abgemeldet und gelöscht.`)
        console.log(`🚪 [${entry.id}] Ereignis: ${type}${data?.reason ? ' (' + data.reason + ')' : ''}, Session wird entfernt`)
        remove(entry.id, { logout: false }).catch((err) => console.error(err.message))
      } else if (type === 'pair-failed') {
        say(
          entry.chat,
          `⌛ Kopplung für <code>${entry.id}</code> nicht abgeschlossen${data.reason ? ` (${data.reason})` : ''}. Starte neu mit /connect ${entry.phone}`
        )
        console.log(`🚪 [${entry.id}] Ereignis: ${type}${data?.reason ? ' (' + data.reason + ')' : ''}, Session wird entfernt`)
        remove(entry.id, { logout: false }).catch((err) => console.error(err.message))
      }
    },
  })
  live.set(entry.id, session)
  session.start().catch((err) => console.error(`[${entry.id}] Start fehlgeschlagen:`, err))
}

async function remove(id, { logout = true } = {}) {
  const session = live.get(id)
  if (session) {
    try {
      if (logout) await session.logout()
      else session.stop()
    } catch (err) {
      console.error(`[${id}] Beenden:`, err.message)
    }
  }
  live.delete(id)
  meta = meta.filter((m) => m.id !== id)
  saveMeta()
  // Kurz warten, damit Baileys keine Dateien mehr in den Ordner schreibt, dann mit Wiederholungen löschen
  await new Promise((r) => setTimeout(r, 1500))
  try {
    await rm(path.join(ROOT, id), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch (err) {
    console.error(`[${id}] Ordner konnte nicht gelöscht werden (bitte von Hand löschen):`, err.message)
  }
}

async function add({ phone, tg, chat }) {
  if (meta.some((m) => m.phone === phone)) throw new Error('Diese Nummer ist bereits als Session verbunden.')
  const entry = { id: `wa${phone}`, phone, tg, chat, created: new Date().toISOString(), linked: false }
  meta.push(entry)
  saveMeta()
  launch(entry)
  return entry
}

const manager = {
  list: () =>
    meta.map((m) => ({
      ...m,
      status: live.get(m.id)?.status ?? 'stopped',
      number: live.get(m.id)?.number ?? '',
    })),
  get: (id) => meta.find((m) => m.id === id),
  add,
  remove,
}

// ---------- Start ----------
const token = CONFIG.TELEGRAM_TOKEN
if (token && !token.startsWith('HIER_')) {
  telegram = startTelegram({
    token,
    adminId: String(CONFIG.ADMIN_ID || ''),
    allowed: CONFIG.ALLOWED.map(String),
    maxPerUser: CONFIG.MAX_PER_USER,
    maxTotal: CONFIG.MAX_TOTAL,
    manager,
  })
} else {
  console.log('⚠️ Kein Telegram-Token in CONFIG eingetragen: Telegram-Steuerung aus, nur gespeicherte Sessions laufen.')
}

for (const entry of meta) launch(entry)
console.log(`⚔️  Kirito-Bot gestartet (${meta.length} gespeicherte Session(s), Präfix: ${PREFIX})`)