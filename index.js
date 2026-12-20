import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

const PREFIX = process.env.PREFIX || '!'
const AUTH_DIR = 'auth'
const logger = pino({ level: 'silent' })

// "491701234567:12@s.whatsapp.net" -> "491701234567"
const bare = (jid) => (jid ? jid.split('@')[0].split(':')[0] : '')

const OWNER_IDS = new Set(
  [process.env.OWNER_NUMBER, process.env.OWNER_LID]
    .filter(Boolean)
    .map((v) => bare(v.trim()))
)

if (OWNER_IDS.size === 0) {
  console.error('Fehler: OWNER_NUMBER fehlt. Kopiere .env.example nach .env und trage deine Nummer ein.')
  process.exit(1)
}

// ---------- Helfer ----------
// Merkt sich die IDs eigener Antworten, damit der Bot nie auf sich selbst reagiert
const sentIds = new Set()
async function send(sock, jid, content, opts) {
  const sent = await sock.sendMessage(jid, content, opts)
  if (sent?.key?.id) {
    sentIds.add(sent.key.id)
    if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value)
  }
  return sent
}

const ctxInfo = (msg) => {
  const m = msg.message
  return (m?.extendedTextMessage || m?.imageMessage || m?.videoMessage)?.contextInfo
}

const quotedText = (msg) => {
  const q = ctxInfo(msg)?.quotedMessage
  return q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || ''
}

// Ziele: @Erwähnungen, Antwort auf Nachricht oder Nummern als Argument
function getTargets(msg, args) {
  const info = ctxInfo(msg)
  const set = new Set(info?.mentionedJid || [])
  if (info?.participant) set.add(info.participant)
  for (const a of args) {
    if (a.startsWith('@')) continue
    const num = a.replace(/\D/g, '')
    if (num.length >= 7) set.add(`${num}@s.whatsapp.net`)
  }
  return [...set]
}

const participantCmd = (action, label) => async (args, { sock, msg, jid }) => {
  const targets = getTargets(msg, args)
  if (!targets.length) return 'Markiere jemanden, antworte auf dessen Nachricht oder gib eine Nummer an.'
  const res = await sock.groupParticipantsUpdate(jid, targets, action)
  const ok = res.filter((r) => String(r.status) === '200').length
  return `${label}: ${ok}/${targets.length} erfolgreich.`
}

const deleteQuietly = async (sock, jid, key) => {
  try {
    await sock.sendMessage(jid, { delete: key })
  } catch {}
}

// ---------- Gruppenbefehle (nur in Gruppen, Bot braucht dafür meist Admin-Rechte) ----------
const groupCommands = {
  // Unsichtbarer Tag: alle werden benachrichtigt, niemand sieht eine Liste
  hidetag: async (args, { sock, msg, jid }) => {
    const meta = await sock.groupMetadata(jid)
    const text = args.join(' ') || quotedText(msg) || '📢'
    await send(sock, jid, { text, mentions: meta.participants.map((p) => p.id) })
    await deleteQuietly(sock, jid, msg.key)
  },

  // Sichtbarer Tag aller Mitglieder
  tagall: async (args, { sock, msg, jid }) => {
    const meta = await sock.groupMetadata(jid)
    const head = args.join(' ') || quotedText(msg) || '📢 Alle mal herhören!'
    const list = meta.participants.map((p) => `• @${bare(p.id)}`).join('\n')
    await send(sock, jid, { text: `${head}\n\n${list}`, mentions: meta.participants.map((p) => p.id) })
  },

  // Nur Admins taggen
  admins: async (args, { sock, jid }) => {
    const meta = await sock.groupMetadata(jid)
    const admins = meta.participants.filter((p) => p.admin)
    const list = admins.map((p) => `• @${bare(p.id)}`).join('\n')
    await send(sock, jid, {
      text: `${args.join(' ') || '👑 Admins'}\n\n${list}`,
      mentions: admins.map((p) => p.id),
    })
  },

  kick: participantCmd('remove', 'Entfernt'),
  add: participantCmd('add', 'Hinzugefügt'),
  promote: participantCmd('promote', 'Zum Admin gemacht'),
  demote: participantCmd('demote', 'Admin entzogen'),

  link: async (args, { sock, jid }) => {
    const code = await sock.groupInviteCode(jid)
    return `https://chat.whatsapp.com/${code}`
  },

  revoke: async (args, { sock, jid }) => {
    const code = await sock.groupRevokeInvite(jid)
    return `Link zurückgesetzt:\nhttps://chat.whatsapp.com/${code}`
  },

  // Nur Admins dürfen schreiben / alle dürfen schreiben
  lock: async (args, { sock, jid }) => {
    await sock.groupSettingUpdate(jid, 'announcement')
    return '🔒 Nur noch Admins dürfen schreiben.'
  },
  unlock: async (args, { sock, jid }) => {
    await sock.groupSettingUpdate(jid, 'not_announcement')
    return '🔓 Alle dürfen wieder schreiben.'
  },

  setname: async (args, { sock, jid }) => {
    if (!args.length) return `Nutzung: ${PREFIX}setname <neuer Name>`
    await sock.groupUpdateSubject(jid, args.join(' '))
    return 'Gruppenname geändert.'
  },
  setdesc: async (args, { sock, jid }) => {
    await sock.groupUpdateDescription(jid, args.join(' '))
    return 'Beschreibung geändert.'
  },

  groupinfo: async (args, { sock, jid }) => {
    const m = await sock.groupMetadata(jid)
    const admins = m.participants.filter((p) => p.admin).length
    return [
      `*${m.subject}*`,
      `Mitglieder: ${m.participants.length} (Admins: ${admins})`,
      `Erstellt: ${new Date(m.creation * 1000).toLocaleDateString('de-DE')}`,
      `Nur Admins schreiben: ${m.announce ? 'ja' : 'nein'}`,
      m.desc ? `\n${m.desc}` : '',
    ].join('\n')
  },

  // Antworte auf eine Nachricht mit !del, um sie zu löschen (fremde nur als Admin)
  del: async (args, { sock, msg, jid }) => {
    const info = ctxInfo(msg)
    if (!info?.stanzaId) return 'Antworte auf die Nachricht, die gelöscht werden soll.'
    const mine = [bare(sock.user?.id), bare(sock.user?.lid)].includes(bare(info.participant))
    await sock.sendMessage(jid, {
      delete: { remoteJid: jid, fromMe: mine, id: info.stanzaId, participant: info.participant },
    })
    await deleteQuietly(sock, jid, msg.key)
  },
}

const GROUP_ONLY = new Set(Object.keys(groupCommands))

// ---------- Befehle ----------
const commands = {
  help: () =>
    [
      '*Befehle*',
      `${PREFIX}ping – Lebenszeichen`,
      `${PREFIX}time – aktuelle Uhrzeit`,
      `${PREFIX}echo <text> – wiederholt deinen Text`,
      `${PREFIX}help – diese Hilfe`,
      '',
      '*Gruppenbefehle*',
      `${PREFIX}hidetag [text] – alle unsichtbar taggen (auch als Antwort auf Nachricht)`,
      `${PREFIX}tagall [text] – alle sichtbar taggen`,
      `${PREFIX}admins [text] – nur Admins taggen`,
      `${PREFIX}kick / add / promote / demote – @person, Antwort oder Nummer`,
      `${PREFIX}link / revoke – Einladungslink anzeigen / zurücksetzen`,
      `${PREFIX}lock / unlock – nur Admins schreiben / alle schreiben`,
      `${PREFIX}setname <name> / setdesc <text>`,
      `${PREFIX}groupinfo – Infos zur Gruppe`,
      `${PREFIX}del – Antwort auf Nachricht löscht sie`,
    ].join('\n'),

  ping: () => 'pong 🏓',

  time: () =>
    new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }),

  echo: (args) => args.join(' ') || 'Nichts zum Wiederholen.',

  ...groupCommands,
}

// ---------- Berechtigung ----------
function isAllowed(sock, msg) {
  const key = msg.key
  const chat = key.remoteJid
  if (!chat || chat === 'status@broadcast') return false

  const own = new Set([bare(sock.user?.id), bare(sock.user?.lid)].filter(Boolean))

  // Gruppen: nur wenn der Absender du selbst bist
  if (chat.endsWith('@g.us')) {
    if (key.fromMe) return true
    return [key.participant, key.participantAlt]
      .filter(Boolean)
      .map(bare)
      .some((id) => OWNER_IDS.has(id))
  }

  // Alle möglichen IDs des Gegenübers (Baileys liefert bei LIDs die Nummer als Alt-Feld)
  const ids = [chat, key.remoteJidAlt, key.participant, key.participantAlt]
    .filter(Boolean)
    .map(bare)

  if (key.fromMe) {
    // Eigene Nachrichten nur im "Notiz an mich"-Chat akzeptieren,
    // sonst würde der Bot auf alles reagieren, was du anderen schreibst.
    return ids.some((id) => own.has(id))
  }

  return ids.some((id) => OWNER_IDS.has(id))
}

function getText(msg) {
  const m = msg.message
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  )
}

// ---------- Verbindung ----------
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('Scanne den QR-Code in WhatsApp (Einstellungen > Verknüpfte Geräte):')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      console.log(`Verbunden als ${bare(sock.user?.id)}`)
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log(`Abgemeldet. Lösche den Ordner "${AUTH_DIR}" und starte neu, um dich neu zu verbinden.`)
        process.exit(0)
      }
      console.log(`Verbindung getrennt (Code ${code}), verbinde neu ...`)
      setTimeout(start, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      try {
        if (!msg.message || sentIds.has(msg.key.id)) continue

        if (!isAllowed(sock, msg)) {
          // Hilfreich zum Finden deiner LID, falls nichts reagiert (nur Konsole, keine Antwort)
          if (!msg.key.fromMe && !msg.key.remoteJid?.endsWith('@g.us')) {
            console.log('Ignoriert von:', msg.key.remoteJid, msg.key.remoteJidAlt || '')
          }
          continue
        }

        const text = getText(msg).trim()
        if (!text.startsWith(PREFIX)) continue

        const [name, ...args] = text.slice(PREFIX.length).split(/\s+/)
        const handler = commands[name.toLowerCase()]
        const jid = msg.key.remoteJid
        const isGroup = jid.endsWith('@g.us')

        if (!handler) {
          await send(sock, jid, { text: `Unbekannter Befehl. ${PREFIX}help zeigt alle Befehle.` }, { quoted: msg })
          continue
        }

        if (GROUP_ONLY.has(name.toLowerCase()) && !isGroup) {
          await send(sock, jid, { text: 'Das geht nur in Gruppen.' }, { quoted: msg })
          continue
        }

        const reply = await handler(args, { sock, msg, jid })
        if (reply) await send(sock, jid, { text: reply }, { quoted: msg })
      } catch (err) {
        console.error('Fehler bei Nachricht:', err)
        try {
          await send(
            sock,
            msg.key.remoteJid,
            { text: '❌ Fehlgeschlagen. Für Gruppenaktionen braucht der Bot Admin-Rechte.' },
            { quoted: msg }
          )
        } catch {}
      }
    }
  })
}

start()
