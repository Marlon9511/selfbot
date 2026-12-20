import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  Browsers,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const run = promisify(execFile)

// Nicht process.env.PREFIX: Termux setzt diese Variable selbst (auf den Installationspfad)
const PREFIX = process.env.BOT_PREFIX || '!'
const AUTH_DIR = 'auth'
const SUDO_FILE = 'sudo.json'
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const MAX_MINUTES = Number(process.env.MAX_MINUTES) || 20
const logger = pino({ level: 'silent' })
const STARTED = Date.now() / 1000
console.log('Bot-Version 6 gestartet, Präfix:', PREFIX)

// "491701234567:12@s.whatsapp.net" -> "491701234567"
const bare = (jid) => (jid ? jid.split('@')[0].split(':')[0] : '')

// Besitzer fest eingetragen, keine .env nötig.
// Falls WhatsApp dich als "...@lid" meldet, trage den Teil vor dem @ bei OWNER_LID ein.
const OWNER_NUMBER = '420607126021'
const OWNER_LID = '276867399606380' // aus deinem Log: Chat "Notiz an mich"

const OWNER_IDS = new Set(
  [OWNER_NUMBER, OWNER_LID].filter(Boolean).map((v) => bare(v.trim()))
)

// ---------- Sudo-Liste (weitere Nutzer, die den Bot verwenden dürfen) ----------
let sudoSet = new Set()
try {
  if (existsSync(SUDO_FILE)) sudoSet = new Set(JSON.parse(readFileSync(SUDO_FILE, 'utf8')))
} catch (err) {
  console.error('sudo.json konnte nicht gelesen werden:', err.message)
}
const saveSudo = () => writeFileSync(SUDO_FILE, JSON.stringify([...sudoSet], null, 2))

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

// Nummer -> LID über Baileys' Mapping (gibt null zurück, wenn unbekannt)
async function resolveLid(sock, jid) {
  try {
    if (!jid || jid.endsWith('@lid')) return jid
    return (await sock.signalRepository?.lidMapping?.getLIDForPN(jid)) || null
  } catch {
    return null
  }
}

const userError = (message) => Object.assign(new Error(message), { user: true })

const ctxInfo = (msg) => {
  const m = normalizeMessageContent(msg.message)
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

// ---------- YouTube-Download über yt-dlp (muss installiert sein, dazu ffmpeg) ----------
async function ytFetch(input, kind) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
  try {
    const query = /^https?:\/\//i.test(input) ? input : `ytsearch1:${input}`

    // 1) Infos holen (Titel, Dauer, echte URL)
    let info
    try {
      const { stdout } = await run(
        YTDLP,
        ['--no-playlist', '--skip-download', '--print', 'title', '--print', 'duration', '--print', 'webpage_url', query],
        { timeout: 60_000 }
      )
      info = stdout.trim().split('\n')
    } catch (err) {
      if (err.code === 'ENOENT') throw userError('yt-dlp ist auf dem Server nicht installiert.')
      console.error('yt-dlp info:', err.stderr || err.message)
      throw userError('Nichts gefunden oder Video nicht abrufbar.')
    }
    const [title, durationRaw, url] = info
    const duration = Number(durationRaw)
    if (!(duration <= MAX_MINUTES * 60)) {
      throw userError(`Zu lang oder Livestream (Limit: ${MAX_MINUTES} Minuten).`)
    }

    // 2) Herunterladen
    const out = path.join(dir, 'out.%(ext)s')
    const args =
      kind === 'audio'
        ? ['--no-playlist', '-x', '--audio-format', 'mp3', '-o', out, url]
        : [
            '--no-playlist',
            '-f', 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/b[height<=480]',
            '--merge-output-format', 'mp4',
            '--max-filesize', '60M',
            '-o', out,
            url,
          ]
    try {
      await run(YTDLP, args, { timeout: 5 * 60_000, maxBuffer: 10 * 1024 * 1024 })
    } catch (err) {
      console.error('yt-dlp download:', err.stderr || err.message)
      throw userError('Download fehlgeschlagen (Datei evtl. zu groß, oder ffmpeg fehlt).')
    }

    const file = (await readdir(dir)).find((f) => f.startsWith('out.'))
    if (!file) throw userError('Download fehlgeschlagen.')
    return { title, buffer: await readFile(path.join(dir, file)) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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

// Diese Befehle darf nur der Besitzer nutzen, nicht die Sudo-User
const OWNER_ONLY = new Set(['sudo'])

// ---------- Befehle ----------
const commands = {
  help: () =>
    [
      '*Befehle*',
      `${PREFIX}ping – Lebenszeichen`,
      `${PREFIX}time – aktuelle Uhrzeit`,
      `${PREFIX}echo <text> – wiederholt deinen Text`,
      `${PREFIX}play <suche oder link> – Audio (MP3) von YouTube`,
      `${PREFIX}video <suche oder link> – Video (MP4, 480p) von YouTube`,
      `${PREFIX}sudo add|del|list – Nutzer freischalten (nur Besitzer)`,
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

  play: async (args, { sock, msg, jid }) => {
    const q = args.join(' ').trim()
    if (!q) return `Nutzung: ${PREFIX}play <Suchbegriff oder YouTube-Link>`
    await send(sock, jid, { text: '⏳ Suche und lade ...' }, { quoted: msg })
    const { title, buffer } = await ytFetch(q, 'audio')
    await send(sock, jid, { audio: buffer, mimetype: 'audio/mpeg', fileName: `${title}.mp3` }, { quoted: msg })
    return `🎵 ${title}`
  },

  video: async (args, { sock, msg, jid }) => {
    const q = args.join(' ').trim()
    if (!q) return `Nutzung: ${PREFIX}video <Suchbegriff oder YouTube-Link>`
    await send(sock, jid, { text: '⏳ Suche und lade ...' }, { quoted: msg })
    const { title, buffer } = await ytFetch(q, 'video')
    await send(sock, jid, { video: buffer, mimetype: 'video/mp4', caption: `🎬 ${title}` }, { quoted: msg })
  },

  // !sudo add <@person | Antwort | Nummer>, !sudo del ..., !sudo list
  // Wie in deinem anderen Bot: Link-Variante mit festen Namen
  ytmp3: (args, ctx) => commands.play(args, ctx),
  ytmp4: (args, ctx) => commands.video(args, ctx),

  sudo: async (args, { sock, msg }) => {
    const action = (args[0] || '').toLowerCase()
    const rest = args.slice(1)

    if (action === 'list') {
      if (!sudoSet.size) return 'Keine Sudo-User.'
      return ['*Sudo-User*', ...[...sudoSet].map((id) => `• ${id}`)].join('\n')
    }

    if (action === 'add' || action === 'del') {
      const targets = getTargets(msg, rest).map(bare).filter((id) => !OWNER_IDS.has(id))
      if (!targets.length) return 'Markiere jemanden, antworte auf dessen Nachricht oder gib eine Nummer an.'
      // Nummer und LID beide speichern, damit der Nutzer in jedem Fall erkannt wird
      const all = new Set(targets)
      for (const id of targets) {
        const lid = await resolveLid(sock, `${id}@s.whatsapp.net`)
        if (lid) all.add(bare(lid))
      }
      for (const id of all) action === 'add' ? sudoSet.add(id) : sudoSet.delete(id)
      saveSudo()
      return action === 'add'
        ? `✅ ${targets.length} Nutzer freigeschaltet.`
        : `🗑️ ${targets.length} Nutzer entfernt.`
    }

    return `Nutzung: ${PREFIX}sudo add|del|list [@person / Antwort / Nummer]`
  },

  ...groupCommands,
}

// ---------- Berechtigung ----------
// Gibt 'owner', 'sudo' oder null zurück
function getRole(sock, msg) {
  const key = msg.key
  const chat = key.remoteJid
  if (!chat || chat === 'status@broadcast') return null

  const isGroup = chat.endsWith('@g.us')
  const own = new Set(
    [bare(sock.user?.id), bare(sock.user?.lid), bare(sock.authState?.creds?.me?.lid)].filter(Boolean)
  )

  // Alle möglichen IDs des Absenders (Baileys liefert bei LIDs die Nummer als Alt-Feld)
  const ids = (
    isGroup
      ? [key.participant, key.participantAlt]
      : [chat, key.remoteJidAlt, key.participant, key.participantAlt]
  )
    .filter(Boolean)
    .map(bare)

  if (key.fromMe) {
    // Gruppen: du selbst. Privat: nur im "Notiz an mich"-Chat,
    // sonst würde der Bot auf alles reagieren, was du anderen schreibst.
    // Wie in deinem anderen Bot: alles, was du selbst schreibst, gilt als Besitzer.
    // Reagiert wird nur auf Nachrichten, die mit dem Präfix beginnen.
    return 'owner'
  }

  if (ids.some((id) => OWNER_IDS.has(id))) return 'owner'
  if (ids.some((id) => sudoSet.has(id))) return 'sudo'
  return null
}

function getText(msg) {
  const m = normalizeMessageContent(msg.message)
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
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('Scanne den QR-Code in WhatsApp (Einstellungen > Verknüpfte Geräte):')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      console.log(`Verbunden als ${bare(sock.user?.id)}`)
      // Besitzer-LID automatisch auflösen (wie im anderen Bot)
      resolveLid(sock, `${OWNER_NUMBER}@s.whatsapp.net`).then((lid) => {
        if (lid) OWNER_IDS.add(bare(lid))
      })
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
    console.log('upsert:', type, messages.length)

    // Eigene Nachrichten vom Handy kommen oft als "append" an
    if (type !== 'notify' && type !== 'append') return

    for (const msg of messages) {
      try {
        if (!msg.message || sentIds.has(msg.key.id)) continue

        // Alte Nachrichten (z. B. History-Sync) ignorieren
        const ts = Number(msg.messageTimestamp) || 0
        if (ts && ts < STARTED - 30) {
          console.log('Zu alt, übersprungen:', Math.round(STARTED - ts), 'Sekunden')
          continue
        }

        console.log('Nachricht:', type, 'fromMe=' + !!msg.key.fromMe, msg.key.remoteJid, Object.keys(msg.message).join(','))

        const role = getRole(sock, msg)
        if (!role) {
          // Hilfreich zum Finden deiner LID, falls nichts reagiert (nur Konsole, keine Antwort)
          if (!msg.key.remoteJid?.endsWith('@g.us')) {
            console.log('Ignoriert:', msg.key.remoteJid, msg.key.remoteJidAlt || '', 'fromMe=' + !!msg.key.fromMe)
          }
          continue
        }

        const text = getText(msg).trim()
        console.log('Rolle:', role, '| Text:', text.slice(0, 30))
        if (!text.startsWith(PREFIX)) continue

        const [rawName, ...args] = text.slice(PREFIX.length).split(/\s+/)
        const name = rawName.toLowerCase()
        const handler = commands[name]
        const jid = msg.key.remoteJid
        const isGroup = jid.endsWith('@g.us')

        if (!handler) {
          await send(sock, jid, { text: `Unbekannter Befehl. ${PREFIX}help zeigt alle Befehle.` }, { quoted: msg })
          continue
        }

        if (OWNER_ONLY.has(name) && role !== 'owner') {
          await send(sock, jid, { text: 'Das darf nur der Besitzer.' }, { quoted: msg })
          continue
        }

        if (GROUP_ONLY.has(name) && !isGroup) {
          await send(sock, jid, { text: 'Das geht nur in Gruppen.' }, { quoted: msg })
          continue
        }

        const reply = await handler(args, { sock, msg, jid, role })
        if (reply) await send(sock, jid, { text: reply }, { quoted: msg })
      } catch (err) {
        console.error('Fehler bei Nachricht:', err)
        try {
          await send(
            sock,
            msg.key.remoteJid,
            { text: err.user ? `❌ ${err.message}` : '❌ Fehlgeschlagen. Bei Gruppenaktionen braucht der Bot Admin-Rechte.' },
            { quoted: msg }
          )
        } catch {}
      }
    }
  })
}

start()
