import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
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
const DEBUG = process.env.BOT_DEBUG === '1' // BOT_DEBUG=1 npm start zeigt jede eingehende Nachricht
const AUTH_DIR = 'auth'
const SUDO_FILE = 'sudo.json'
const SETTINGS_FILE = 'settings.json'
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const MAX_MINUTES = Number(process.env.MAX_MINUTES) || 20
const logger = pino({ level: 'silent' })
const STARTED = Date.now() / 1000

// "491701234567:12@s.whatsapp.net" -> "491701234567"
const bare = (jid) => (jid ? jid.split('@')[0].split(':')[0] : '')

// Besitzer fest eingetragen, keine .env nötig.
// Falls WhatsApp dich als "...@lid" meldet, trage den Teil vor dem @ bei OWNER_LID ein.
const OWNER_NUMBER = '420607126021'
const OWNER_LID = '276867399606380' // aus deinem Log: Chat "Notiz an mich"

const OWNER_IDS = new Set(
  [OWNER_NUMBER, OWNER_LID].filter(Boolean).map((v) => bare(v.trim()))
)

// ---------- Kirito-Style ----------
const LINE = '━━━━━━━━━━━━━━━━━━━━'

// Einheitlicher Rahmen für alle Antworten
const frame = (title, lines = []) =>
  [`⚔️ *${title.toUpperCase()}* ⚔️`, LINE, ...lines, LINE, '🖤 _Kirito-Bot_'].join('\n')

const ok = (text) => `✅ ${text}`
const warn = (text) => `⚠️ ${text}`

// Lebensbalken wie im Spiel: je schneller, desto voller
function hpBar(ms) {
  const level = ms < 300 ? 5 : ms < 600 ? 4 : ms < 1000 ? 3 : ms < 2000 ? 2 : 1
  return '🟩'.repeat(level) + '⬛'.repeat(5 - level)
}

// ---------- Sudo-Liste (weitere Nutzer, die den Bot verwenden dürfen) ----------
let sudoSet = new Set()
try {
  if (existsSync(SUDO_FILE)) sudoSet = new Set(JSON.parse(readFileSync(SUDO_FILE, 'utf8')))
} catch (err) {
  console.error('sudo.json konnte nicht gelesen werden:', err.message)
}
const saveSudo = () => writeFileSync(SUDO_FILE, JSON.stringify([...sudoSet], null, 2))

// ---------- Einstellungen (bleiben nach Neustart erhalten) ----------
const scoped = () => ({ groups: false, private: false, chats: [] })
let settings = {
  public: false, // Bot für alle offen
  online: false, // immer online
  autoread: scoped(), // Nachrichten automatisch lesen
  autotyping: scoped(), // "schreibt ..." anzeigen
  antilink: {}, // { [gruppenJid]: 'delete' | 'kick' }
}
try {
  if (existsSync(SETTINGS_FILE)) {
    settings = { ...settings, ...JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) }
  }
} catch (err) {
  console.error('settings.json konnte nicht gelesen werden:', err.message)
}
const saveSettings = () => writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))

const featureOn = (feature, jid) => {
  const f = settings[feature]
  return f.chats.includes(jid) || (jid.endsWith('@g.us') ? f.groups : f.private)
}

const parseState = (v) => (v === 'on' ? true : v === 'off' ? false : null)

// Gemeinsamer Schalter für autoread / autotyping
const scopedToggle = (feature, label) => async (args, { jid }) => {
  const f = settings[feature]
  const a = (args[0] || '').toLowerCase()
  const b = (args[1] || '').toLowerCase()
  const usage = warn(
    `Nutzung:\n${PREFIX}${feature} on|off — nur dieser Chat\n${PREFIX}${feature} groups on|off — alle Gruppen\n${PREFIX}${feature} private on|off — alle Privatchats`
  )

  if (a === 'groups' || a === 'private') {
    const s = parseState(b)
    if (s === null) return usage
    f[a] = s
    saveSettings()
    return ok(`${label} für ${a === 'groups' ? 'alle Gruppen' : 'alle Privatchats'}: *${b}*`)
  }

  const s = parseState(a)
  if (s === null) return usage
  f.chats = s ? [...new Set([...f.chats, jid])] : f.chats.filter((c) => c !== jid)
  saveSettings()
  return ok(`${label} in diesem Chat: *${a}*`)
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

const NO_TARGET = warn('Wen meinst du? Markiere jemanden, antworte auf dessen Nachricht oder gib eine Nummer an.')

const participantCmd = (action, label, icon) => async (args, { sock, msg, jid }) => {
  const targets = getTargets(msg, args)
  if (!targets.length) return NO_TARGET
  const res = await sock.groupParticipantsUpdate(jid, targets, action)
  const done = res.filter((r) => String(r.status) === '200').length
  return frame(label, [`${icon} Erfolgreich: *${done}/${targets.length}*`])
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
      if (err.code === 'ENOENT') throw userError('yt-dlp ist nicht installiert.')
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
    const head = args.join(' ') || quotedText(msg) || 'Alle Spieler zu den Waffen!'
    const list = meta.participants.map((p) => `🗡️ @${bare(p.id)}`)
    await send(sock, jid, {
      text: frame('Ruf der Gilde', [`📢 ${head}`, '', ...list]),
      mentions: meta.participants.map((p) => p.id),
    })
  },

  // Nur Admins taggen
  admins: async (args, { sock, jid }) => {
    const meta = await sock.groupMetadata(jid)
    const admins = meta.participants.filter((p) => p.admin)
    const list = admins.map((p) => `👑 @${bare(p.id)}`)
    await send(sock, jid, {
      text: frame('Gildenführer', [`📢 ${args.join(' ') || 'Die Anführer werden gerufen!'}`, '', ...list]),
      mentions: admins.map((p) => p.id),
    })
  },

  kick: participantCmd('remove', 'Verbannt', '🚪'),
  add: participantCmd('add', 'Rekrutiert', '🤝'),
  promote: participantCmd('promote', 'Befördert', '👑'),
  demote: participantCmd('demote', 'Degradiert', '⬇️'),

  link: async (args, { sock, jid }) => {
    const code = await sock.groupInviteCode(jid)
    return frame('Einladung', [`🔗 https://chat.whatsapp.com/${code}`])
  },

  revoke: async (args, { sock, jid }) => {
    const code = await sock.groupRevokeInvite(jid)
    return frame('Neuer Schlüssel', ['♻️ Link zurückgesetzt:', `🔗 https://chat.whatsapp.com/${code}`])
  },

  // Nur Admins dürfen schreiben / alle dürfen schreiben
  lock: async (args, { sock, jid }) => {
    await sock.groupSettingUpdate(jid, 'announcement')
    return frame('Gilde versiegelt', ['🔒 Nur noch Admins dürfen schreiben.'])
  },
  unlock: async (args, { sock, jid }) => {
    await sock.groupSettingUpdate(jid, 'not_announcement')
    return frame('Gilde geöffnet', ['🔓 Alle dürfen wieder schreiben.'])
  },

  setname: async (args, { sock, jid }) => {
    if (!args.length) return warn(`Nutzung: ${PREFIX}setname <neuer Name>`)
    await sock.groupUpdateSubject(jid, args.join(' '))
    return ok('Gruppenname geändert.')
  },
  setdesc: async (args, { sock, jid }) => {
    await sock.groupUpdateDescription(jid, args.join(' '))
    return ok('Beschreibung geändert.')
  },

  groupinfo: async (args, { sock, jid }) => {
    const m = await sock.groupMetadata(jid)
    const admins = m.participants.filter((p) => p.admin).length
    return frame(m.subject, [
      `👥 Mitglieder: *${m.participants.length}*`,
      `👑 Admins: *${admins}*`,
      `📅 Gegründet: *${new Date(m.creation * 1000).toLocaleDateString('de-DE')}*`,
      `${m.announce ? '🔒' : '🔓'} Schreiben: *${m.announce ? 'nur Admins' : 'alle'}*`,
      ...(m.desc ? ['', `📜 ${m.desc}`] : []),
    ])
  },

  // Antworte auf eine Nachricht mit !del, um sie zu löschen (fremde nur als Admin)
  del: async (args, { sock, msg, jid }) => {
    const info = ctxInfo(msg)
    if (!info?.stanzaId) return warn('Antworte auf die Nachricht, die gelöscht werden soll.')
    const mine = [bare(sock.user?.id), bare(sock.user?.lid)].includes(bare(info.participant))
    await sock.sendMessage(jid, {
      delete: { remoteJid: jid, fromMe: mine, id: info.stanzaId, participant: info.participant },
    })
    await deleteQuietly(sock, jid, msg.key)
  },

  // !antilink on (Link löschen) | kick (löschen + entfernen) | off
  antilink: (args, { jid }) => {
    const a = (args[0] || '').toLowerCase()
    if (a === 'on') settings.antilink[jid] = 'delete'
    else if (a === 'kick') settings.antilink[jid] = 'kick'
    else if (a === 'off') delete settings.antilink[jid]
    else {
      const now = settings.antilink[jid]
      return warn(
        `Nutzung:\n${PREFIX}antilink on — Links löschen\n${PREFIX}antilink kick — löschen + Sender entfernen\n${PREFIX}antilink off — aus\n\nAktuell: *${now === 'kick' ? 'kick' : now ? 'löschen' : 'aus'}*`
      )
    }
    saveSettings()
    return frame('Antilink', [
      a === 'off'
        ? '🔓 Links sind in dieser Gruppe wieder erlaubt.'
        : `🛡️ Aktiv: ${a === 'kick' ? 'Link löschen und Sender entfernen' : 'Links werden gelöscht'}.`,
      '_Admins, Besitzer und Verbündete sind ausgenommen. Der Bot braucht Admin-Rechte._',
    ])
  },
}

// Diese Befehle funktionieren nur in Gruppen
const GROUP_ONLY = new Set(Object.keys(groupCommands))

// Diese Befehle darf nur der Besitzer nutzen, nicht die Sudo-User
const OWNER_ONLY = new Set(['sudo', 'ban', 'autoread', 'autotyping', 'public', 'online', 'settings', 'antilink'])

// Das dürfen Fremde im öffentlichen Modus
const PUBLIC_ALLOWED = new Set(['help', 'ping', 'time', 'echo', 'play', 'video', 'ytmp3', 'ytmp4', 'groupinfo'])

// ---------- Befehle ----------
const commands = {
  help: () => {
    const p = PREFIX
    return [
      `⚔️ *KIRITO-BOT* ⚔️`,
      '_Der schwarze Schwertkämpfer_',
      LINE,
      '🗡️ *ALLGEMEIN*',
      `› ${p}ping — Reaktionszeit`,
      `› ${p}time — Uhrzeit`,
      `› ${p}echo <text> — Text wiederholen`,
      `› ${p}help — dieses Menü`,
      `› ${p}ban <nummer> — Prank-Nachricht (nur Besitzer)`,
      '',
      '🎵 *MEDIEN*',
      `› ${p}play <suche/link> — MP3 von YouTube`,
      `› ${p}video <suche/link> — MP4 von YouTube`,
      `› ${p}ytmp3 / ${p}ytmp4 <link> — wie oben`,
      '',
      '⚙️ *EINSTELLUNGEN (Besitzer)*',
      `› ${p}autoread on|off — Chat automatisch lesen`,
      `› ${p}autoread groups|private on|off — alle Gruppen / Privatchats`,
      `› ${p}autotyping on|off — "schreibt ..." anzeigen (gleiche Optionen)`,
      `› ${p}online on|off — immer online`,
      `› ${p}public on|off — Bot für alle öffnen`,
      `› ${p}settings — aktueller Status`,
      '',
      '🛡️ *GRUPPE*',
      `› ${p}hidetag [text] — alle unsichtbar taggen`,
      `› ${p}tagall [text] — alle sichtbar taggen`,
      `› ${p}admins [text] — Admins taggen`,
      `› ${p}groupinfo — Infos zur Gruppe`,
      `› ${p}link / ${p}revoke — Einladungslink`,
      `› ${p}del — Antwort auf Nachricht löscht sie`,
      `› ${p}antilink on|kick|off — Links verbieten`,
      '',
      '👑 *VERWALTUNG*',
      `› ${p}kick / ${p}add — verbannen / rekrutieren`,
      `› ${p}promote / ${p}demote — Admin geben / nehmen`,
      `› ${p}lock / ${p}unlock — Schreibrechte`,
      `› ${p}setname / ${p}setdesc — Name / Beschreibung`,
      `› ${p}sudo add|del|list — Verbündete (nur Besitzer)`,
      LINE,
      '🖤 _Link Start!_',
    ].join('\n')
  },

  // Misst, wie lange das Senden der Antwort dauert, und trägt die Zeit danach nach
  ping: async (args, { sock, msg, jid }) => {
    const start = Date.now()
    const sent = await send(sock, jid, { text: '⚔️ Switch!' }, { quoted: msg })
    const ms = Date.now() - start
    const text = frame('Pong', [`⏱️ Reaktionszeit: *${ms} ms*`, hpBar(ms)])
    try {
      await sock.sendMessage(jid, { text, edit: sent.key })
    } catch {
      await send(sock, jid, { text })
    }
  },

  time: () =>
    frame('Uhrzeit', [
      `🕒 ${new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'full', timeStyle: 'medium' })}`,
    ]),

  echo: (args) => (args.length ? args.join(' ') : warn('Nichts zum Wiederholen.')),

  play: async (args, { sock, msg, jid }) => {
    const q = args.join(' ').trim()
    if (!q) return warn(`Nutzung: ${PREFIX}play <Suchbegriff oder YouTube-Link>`)
    await send(sock, jid, { text: '🎵 Suche läuft ... _Link Start!_' }, { quoted: msg })
    const { title, buffer } = await ytFetch(q, 'audio')
    await send(sock, jid, { audio: buffer, mimetype: 'audio/mpeg', fileName: `${title}.mp3` }, { quoted: msg })
    return frame('Jetzt läuft', [`🎵 ${title}`])
  },

  video: async (args, { sock, msg, jid }) => {
    const q = args.join(' ').trim()
    if (!q) return warn(`Nutzung: ${PREFIX}video <Suchbegriff oder YouTube-Link>`)
    await send(sock, jid, { text: '🎬 Suche läuft ... _Link Start!_' }, { quoted: msg })
    const { title, buffer } = await ytFetch(q, 'video')
    await send(sock, jid, { video: buffer, mimetype: 'video/mp4', caption: frame('Video', [`🎬 ${title}`]) }, { quoted: msg })
  },

  // Link-Varianten wie in deinem anderen Bot
  ytmp3: (args, ctx) => commands.play(args, ctx),
  ytmp4: (args, ctx) => commands.video(args, ctx),

  // !ban <nummer> — harmlose Prank-Nachricht (nur Besitzer)
  ban: async (args, { sock }) => {
    const number = (args[0] || '').replace(/\D/g, '')
    if (number.length < 7 || number.length > 15) {
      return warn(`Nutzung: ${PREFIX}ban 491701234567`)
    }

    const [res] = (await sock.onWhatsApp(`${number}@s.whatsapp.net`)) || []
    if (!res?.exists) return warn('Diese Nummer ist nicht bei WhatsApp.')

    const prankText = [
      '⚠️ *KIRITO-BOT – PRANK-MELDUNG* ⚠️',
      '',
      'Hey! 😂',
      '',
      'Du wurdest gerade für einen Moment',
      'vom Kirito-Bot virtuell gebannt!',
      '',
      'Keine Sorge: Das ist nur ein Spaß.',
      'Dein WhatsApp-Konto ist NICHT gesperrt. 🖤',
      '',
      '⚔️ _Link Start!_',
    ].join('\n')

    await send(sock, res.jid, { text: prankText })
    return ok(`Spaßnachricht an ${number} gesendet.`)
  },

  // !sudo add <@person | Antwort | Nummer>, !sudo del ..., !sudo list
  sudo: async (args, { sock, msg }) => {
    const action = (args[0] || '').toLowerCase()
    const rest = args.slice(1)

    if (action === 'list') {
      if (!sudoSet.size) return frame('Verbündete', ['Noch niemand freigeschaltet.'])
      return frame('Verbündete', [...sudoSet].map((id) => `🗡️ ${id}`))
    }

    if (action === 'add' || action === 'del') {
      const targets = getTargets(msg, rest).map(bare).filter((id) => !OWNER_IDS.has(id))
      if (!targets.length) return NO_TARGET
      // Nummer und LID beide speichern, damit der Nutzer in jedem Fall erkannt wird
      const all = new Set(targets)
      for (const id of targets) {
        const lid = await resolveLid(sock, `${id}@s.whatsapp.net`)
        if (lid) all.add(bare(lid))
      }
      for (const id of all) action === 'add' ? sudoSet.add(id) : sudoSet.delete(id)
      saveSudo()
      return action === 'add'
        ? frame('Neuer Verbündeter', [`🤝 ${targets.length} Nutzer freigeschaltet.`])
        : frame('Bündnis beendet', [`🗑️ ${targets.length} Nutzer entfernt.`])
    }

    return warn(`Nutzung: ${PREFIX}sudo add|del|list [@person / Antwort / Nummer]`)
  },

  // Chats automatisch als gelesen markieren
  autoread: scopedToggle('autoread', 'Autoread'),

  // "schreibt ..." anzeigen, sobald jemand schreibt
  autotyping: scopedToggle('autotyping', 'Autotyping'),

  // Immer online
  online: async (args, { sock }) => {
    const s = parseState((args[0] || '').toLowerCase())
    if (s === null) return warn(`Nutzung: ${PREFIX}online on|off`)
    settings.online = s
    saveSettings()
    try {
      await sock.sendPresenceUpdate(s ? 'available' : 'unavailable')
    } catch {}
    return s
      ? frame('Wachsam', ['🟢 Der Bot bleibt jetzt dauerhaft online.'])
      : frame('Ruhemodus', ['⚫ Der Bot zeigt sich nicht mehr als online.'])
  },

  // Öffentlicher Modus: jeder darf die erlaubten Befehle nutzen
  public: (args) => {
    const s = parseState((args[0] || '').toLowerCase())
    if (s === null) return warn(`Nutzung: ${PREFIX}public on|off`)
    settings.public = s
    saveSettings()
    return s
      ? frame('Tore geöffnet', ['🌍 Jeder darf jetzt die freigegebenen Skills nutzen.'])
      : frame('Tore geschlossen', ['🔒 Nur Besitzer und Verbündete.'])
  },

  settings: () => {
    const yn = (v) => (v ? '✅' : '❌')
    const line = (name, f) => `${name}: Gruppen ${yn(f.groups)} · Privat ${yn(f.private)} · Einzelchats *${f.chats.length}*`
    return frame('Status', [
      `🌍 Öffentlich: ${yn(settings.public)}`,
      `🟢 Immer online: ${yn(settings.online)}`,
      line('👁️ Autoread', settings.autoread),
      line('⌨️ Autotyping', settings.autotyping),
      `🛡️ Antilink aktiv in *${Object.keys(settings.antilink).length}* Gruppen`,
    ])
  },

  ...groupCommands,
}

// ---------- Berechtigung ----------
// Gibt 'owner', 'sudo', 'public' oder null zurück
function getRole(sock, msg) {
  const key = msg.key
  const chat = key.remoteJid
  if (!chat || chat === 'status@broadcast') return null

  const isGroup = chat.endsWith('@g.us')

  // Alle möglichen IDs des Absenders (Baileys liefert bei LIDs die Nummer als Alt-Feld)
  const ids = (
    isGroup
      ? [key.participant, key.participantAlt]
      : [chat, key.remoteJidAlt, key.participant, key.participantAlt]
  )
    .filter(Boolean)
    .map(bare)

  // Alles, was du selbst schreibst, gilt als Besitzer.
  // Reagiert wird nur auf Nachrichten, die mit dem Präfix beginnen.
  if (key.fromMe) return 'owner'

  if (ids.some((id) => OWNER_IDS.has(id))) return 'owner'
  if (ids.some((id) => sudoSet.has(id))) return 'sudo'
  if (settings.public) return 'public'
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

// ---------- Antilink ----------
const LINK_RE = /(?:https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+/i

// Gibt true zurück, wenn die Nachricht wegen eines Links behandelt wurde
async function antilinkCheck(sock, msg) {
  const jid = msg.key.remoteJid
  if (!jid?.endsWith('@g.us') || msg.key.fromMe) return false
  const mode = settings.antilink[jid]
  if (!mode) return false

  const text = getText(msg)
  if (!LINK_RE.test(text)) return false
  // Bot-Befehle (z. B. !play <link>) nicht blockieren
  if (text.trim().startsWith(PREFIX)) return false

  // Besitzer und Verbündete sind ausgenommen
  const role = getRole(sock, msg)
  if (role === 'owner' || role === 'sudo') return false

  const senderIds = [msg.key.participant, msg.key.participantAlt].filter(Boolean).map(bare)

  // Admins sind ausgenommen
  try {
    const meta = await sock.groupMetadata(jid)
    const isAdmin = meta.participants.some(
      (p) =>
        p.admin &&
        [p.id, p.lid, p.phoneNumber].filter(Boolean).map(bare).some((id) => senderIds.includes(id))
    )
    if (isAdmin) return false
  } catch (err) {
    console.error('antilink groupMetadata:', err.message)
    return false
  }

  try {
    await sock.sendMessage(jid, { delete: msg.key })
    if (mode === 'kick' && msg.key.participant) {
      await sock.groupParticipantsUpdate(jid, [msg.key.participant], 'remove')
      await send(sock, jid, {
        text: frame('Antilink', [`🚪 @${bare(msg.key.participant)} wurde wegen eines Links entfernt.`]),
        mentions: [msg.key.participant],
      })
    } else {
      await send(sock, jid, {
        text: warn(`@${bare(msg.key.participant)} hier sind keine Links erlaubt.`),
        mentions: msg.key.participant ? [msg.key.participant] : [],
      })
    }
  } catch (err) {
    console.error('antilink (Bot braucht Admin-Rechte):', err.message)
  }
  return true
}

// ---------- Verbindung ----------
let onlineTimer

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  clearInterval(onlineTimer)

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    // Nur online anzeigen, wenn "immer online" aktiv ist (sonst kommen Handy-Benachrichtigungen weiter an)
    markOnlineOnConnect: settings.online,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('📱 Scanne den QR-Code in WhatsApp (Einstellungen > Verknüpfte Geräte):')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      console.log(`⚔️  Link Start! Verbunden als ${bare(sock.user?.id)} (Präfix: ${PREFIX})`)
      // Besitzer-LID automatisch auflösen
      resolveLid(sock, `${OWNER_NUMBER}@s.whatsapp.net`).then((lid) => {
        if (lid) OWNER_IDS.add(bare(lid))
      })

      // Immer online: alle 30 Sekunden "available" senden
      clearInterval(onlineTimer)
      if (settings.online) sock.sendPresenceUpdate('available').catch(() => {})
      onlineTimer = setInterval(() => {
        if (settings.online) sock.sendPresenceUpdate('available').catch(() => {})
      }, 30_000)
    }

    if (connection === 'close') {
      clearInterval(onlineTimer)
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log(`🚪 Abgemeldet. Lösche den Ordner "${AUTH_DIR}" und starte neu, um dich neu zu verbinden.`)
        process.exit(0)
      }
      console.log(`🔄 Verbindung getrennt (Code ${code}), verbinde neu ...`)
      setTimeout(start, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // Eigene Nachrichten vom Handy kommen oft als "append" an
    if (type !== 'notify' && type !== 'append') return

    for (const msg of messages) {
      try {
        if (!msg.message || sentIds.has(msg.key.id)) continue

        // Alte Nachrichten (z. B. History-Sync) ignorieren
        const ts = Number(msg.messageTimestamp) || 0
        if (ts && ts < STARTED - 30) continue

        if (DEBUG) {
          console.log('Nachricht:', type, 'fromMe=' + !!msg.key.fromMe, msg.key.remoteJid, Object.keys(msg.message).join(','))
        }

        // Autoread / Autotyping (nur bei Nachrichten anderer)
        const chatJid = msg.key.remoteJid
        if (!msg.key.fromMe && chatJid && chatJid !== 'status@broadcast') {
          if (featureOn('autoread', chatJid)) sock.readMessages([msg.key]).catch(() => {})
          if (featureOn('autotyping', chatJid)) {
            sock.sendPresenceUpdate('composing', chatJid).catch(() => {})
            setTimeout(() => sock.sendPresenceUpdate('paused', chatJid).catch(() => {}), 3000)
          }
        }

        // Antilink: Nachricht mit Link wurde bereits behandelt
        if (await antilinkCheck(sock, msg)) continue

        const role = getRole(sock, msg)
        if (!role) {
          if (DEBUG && !msg.key.remoteJid?.endsWith('@g.us')) {
            console.log('Ignoriert:', msg.key.remoteJid, msg.key.remoteJidAlt || '')
          }
          continue
        }

        const text = getText(msg).trim()
        if (!text.startsWith(PREFIX)) continue

        const [rawName, ...args] = text.slice(PREFIX.length).split(/\s+/)
        const name = rawName.toLowerCase()
        const handler = commands[name]
        const jid = msg.key.remoteJid
        const isGroup = jid.endsWith('@g.us')

        console.log(`⚔️  [${role}] ${PREFIX}${name}`)

        if (!handler) {
          await send(sock, jid, { text: `❓ Unbekannter Skill. ${PREFIX}help zeigt dein Menü.` }, { quoted: msg })
          continue
        }

        if (OWNER_ONLY.has(name) && role !== 'owner') {
          await send(sock, jid, { text: '🔒 Das darf nur der schwarze Schwertkämpfer (Besitzer).' }, { quoted: msg })
          continue
        }

        if (role === 'public' && !PUBLIC_ALLOWED.has(name)) {
          await send(sock, jid, { text: '🔒 Dieser Skill ist im öffentlichen Modus nicht verfügbar.' }, { quoted: msg })
          continue
        }

        if (GROUP_ONLY.has(name) && !isGroup) {
          await send(sock, jid, { text: '🏰 Dieser Skill funktioniert nur in Gruppen.' }, { quoted: msg })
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
            {
              text: err.user
                ? `❌ ${err.message}`
                : '❌ Der Skill ist fehlgeschlagen. Bei Gruppenaktionen braucht der Bot Admin-Rechte.',
            },
            { quoted: msg }
          )
        } catch {}
      }
    }
  })
}

start()
