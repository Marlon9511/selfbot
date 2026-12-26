import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  downloadContentFromMessage,
  Browsers,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import { execFile } from 'node:child_process'
import { promisify, format } from 'node:util'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sendMenuCarousel, buttonId } from './menu-carousel.js'

const run = promisify(execFile)

// ============================================================
// 🔑 HIER DEINEN VERIPHONE-API-KEY EINTRAGEN (zwischen die Anführungszeichen)
// Key holen: https://veriphone.io (Registrieren -> Dashboard)
// ============================================================
const VERIPHONE_KEY = '6F8511966AC64D949EBFB7941B8F32C1'

// 🔑 Key für Ban-Check und Einspruch (baron0.com)
const BANCHECK_KEY = 'bk_v1_LEQw72qWid0k6g11t232I-Ga6qcTX6OugSk0OnAeuGc-TNgZ7R68TjBrvGq0WIFYEqsxE0zPIPIIRaj9xgOmV_XHmU8NBJBMilMFSLpQclHt3gsHZK3x72dII4mk9lpNfZZByY7vLd95eOdRaBhxVVNe42Wn5donWCUt7wYBeisDZLEzqmp38G62Zg9wTOpVyY_Urlz6H5fgaSVkEPHsdkhvhcEjd2clgDwzgzFwqIrLSdiBYHTdgjwSFpr33dU244H2yThWlPt962raD3jCHAn8c9cAtJDpEFmu9wGxUbZtr5uAecZ6RHECWGkdvQyA20n0eJxRiioHE67bYIh5wTVOt_mfxUMRgqJTprocFNjTAPsF6JrmrlleoJj74P_HJwXD_WBBRCNTLKf6JZwGluNGJU1ipPgHpYJ2PJOlPZ0uOm2D646XmhJB5ImgO_rXACrvudJCB3yXPAY60qS16ha-0e_5bU_eeNNUAuwcP6ztAkVEusd6B_txP-vA_RfkLC-P7rcKHKwxWZt0lLGtV_GwKRV53RL_lz7fUwFE9-_SN2hdOpotVgQny1s7Z5KeTT1WAnhN3aVaAw'
// ============================================================

// Nicht process.env.PREFIX: Termux setzt diese Variable selbst (auf den Installationspfad)
const DEFAULT_PREFIX = process.env.BOT_PREFIX || '!'
const PREFIX = DEFAULT_PREFIX
const DEBUG = process.env.BOT_DEBUG === '1'
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const MAX_MINUTES = Number(process.env.MAX_MINUTES) || 60
const PAIR_TIMEOUT_MS = 3 * 60_000
// DEINE Nummer (nur Ziffern, z. B. '491701234567'): nur diese Session darf ALLE Daten sichern
const MAIN_OWNER = '4934160728945' // Hauptowner
const ADMIN_NUMBER = process.env.ADMIN_NUMBER || MAIN_OWNER
// Befehle mit mehreren Namen werden zusammen gesperrt
const ALIASES = [
  ['play', 'ytmp3'], ['video', 'ytmp4'], ['translate', 'tr'], ['sticker', 's'], ['newsession', 'addsession'],
  ['setpname', 'setwaname'], ['bancheck', 'checkban'], ['einspruch', 'appeal'], ['einspruchstatus', 'appealstatus'],
  ['help', 'menu'],
]
const aliasesOf = (name) => ALIASES.find((g) => g.includes(name)) || [name]
const PAIRING_CODE = 'KIRITO11' // fester Kopplungscode, genau 8 Zeichen
const NAME_MAX = 25 // Profilname bei normalem WhatsApp
const BUSINESS_NAME_MAX = 75 // Profilname bei WhatsApp Business (hier anpassen, falls WhatsApp das Limit ändert)
const logger = pino({ level: 'silent' })

// ---------- Logs im SAO-Stil ----------
const C = { reset: '\x1b[0m', dim: '\x1b[90m', cyan: '\x1b[96m', green: '\x1b[92m', yellow: '\x1b[93m', red: '\x1b[91m', magenta: '\x1b[95m' }
const LOG_STYLES = [
  [/Link Start/i, 'green', '✦ LINK START'],
  [/getrennt|verbinde neu/i, 'yellow', '↻ RECONNECT '],
  [/Einmalansicht/i, 'magenta', '◈ ITEM      '],
  [/\[(owner|sudo|public)\]/, 'cyan', '⚔ SKILL     '],
]

function saoFormat(text, isError) {
  const time = new Date().toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' })
  const found = LOG_STYLES.find(([re]) => re.test(text))
  const [, color, label] = isError ? [null, 'red', '✖ ALERT     '] : found || [null, 'cyan', '◇ SYSTEM    ']
  let player = ''
  let body = text.replace(/^[⚔️🔄📨\s]+/u, '')
  const m = body.match(/^\[([^\]]+)\]\s*/)
  if (m) {
    const id = m[1].replace(/^(wa|s-|qr-)/, '')
    player = `${C.magenta}‹${id.slice(-4)}›${C.reset} `
    body = body.slice(m[0].length)
  }
  body = body.replace(/^Link Start! /, '').replace(/^\[(owner|sudo|public)\]\s*/, '$1 ▸ ')
  return `${C.dim}${time}${C.reset} ${C[color]}${label}${C.reset} ${player}${body}`
}

for (const [method, isError] of [['log', false], ['warn', true], ['error', true]]) {
  const original = console[method].bind(console)
  console[method] = (...args) => {
    if (typeof args[0] !== 'string') return original(...args)
    original(saoFormat(format(...args), isError))
  }
}

// "491701234567:12@s.whatsapp.net" -> "491701234567"
const bare = (jid) => (jid ? jid.split('@')[0].split(':')[0] : '')

// ---------- Kirito-Style ----------
const LINE = '━━━━━━━━━━━━━━━━━━━━'
const frame = (title, lines = []) =>
  [`⚔️ *${title.toUpperCase()}* ⚔️`, LINE, ...lines, LINE, '🖤 _Kirito-Bot_'].join('\n')
const ok = (text) => `✅ ${text}`
const warn = (text) => `⚠️ ${text}`

function hpBar(ms) {
  const level = ms < 300 ? 5 : ms < 600 ? 4 : ms < 1000 ? 3 : ms < 2000 ? 2 : 1
  return '🟩'.repeat(level) + '⬛'.repeat(5 - level)
}

const parseState = (v) => (v === 'on' ? true : v === 'off' ? false : null)
const userError = (message) => Object.assign(new Error(message), { user: true })
const LINK_RE = /(?:https?:\/\/|www\.)\S+|chat\.whatsapp\.com\/\S+/i

// ---------- Helfer ohne Session-Zustand ----------
async function resolveLid(sock, jid) {
  try {
    if (!jid || jid.endsWith('@lid')) return jid
    return (await sock.signalRepository?.lidMapping?.getLIDForPN(jid)) || null
  } catch {
    return null
  }
}

const ctxInfo = (msg) => {
  const m = normalizeMessageContent(msg.message)
  return (m?.extendedTextMessage || m?.imageMessage || m?.videoMessage)?.contextInfo
}

const quotedText = (msg) => {
  const q = ctxInfo(msg)?.quotedMessage
  return q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || ''
}

function getText(msg) {
  const m = normalizeMessageContent(msg.message)
  if (!m) return ''
  return (
    buttonId(msg.message) ||
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  )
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
const YT_BASE = [
  '--no-playlist', '--no-progress', '--js-runtimes', 'node',
  '--socket-timeout', '30', '--retries', '10', '--fragment-retries', '10',
  '--extractor-retries', '3', '--retry-sleep', '5', '--force-ipv4',
]

async function ytRun(args, timeout) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(YTDLP, [...YT_BASE, ...args], { timeout, maxBuffer: 20 * 1024 * 1024 })
    } catch (err) {
      if (err.code === 'ENOENT') throw userError('yt-dlp ist nicht installiert.')
      console.error(`yt-dlp Versuch ${attempt}/3:`, err.stderr || err.message)
      if (attempt >= 3) throw userError('Download nach 3 Versuchen fehlgeschlagen. Versuche es später erneut.')
      await new Promise((r) => setTimeout(r, attempt * 5000))
    }
  }
}

let ytQueue = Promise.resolve()

// Ein Download nach dem anderen, die Datei wird erst nach dem Senden gelöscht
function ytFetch(input, kind, deliver) {
  const job = ytQueue.then(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
    try {
      const query = /^https?:\/\//i.test(input) ? input : `ytsearch1:${input}`
      const { stdout } = await ytRun(
        ['--skip-download', '--print', 'title', '--print', 'duration', '--print', 'webpage_url', query],
        2 * 60_000
      )
      const [title, durationRaw, url] = stdout.trim().split('\n')
      if (!(Number(durationRaw) <= MAX_MINUTES * 60)) {
        throw userError(`Zu lang oder Livestream (Limit: ${MAX_MINUTES} Minuten).`)
      }

      const format =
        kind === 'audio'
          ? ['-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '128K']
          : ['-f', 'bv*[height<=360][ext=mp4]+ba[ext=m4a]/b[height<=360]', '--merge-output-format', 'mp4']

      await ytRun([...format, '--max-filesize', '500M', '-o', path.join(dir, 'out.%(ext)s'), url], 30 * 60_000)

      const wanted = kind === 'audio' ? 'out.mp3' : 'out.mp4'
      if (!(await readdir(dir)).includes(wanted)) throw userError('Download fehlgeschlagen (Datei evtl. zu groß).')

      const file = path.join(dir, wanted)
      await deliver({ title, file, size: (await stat(file)).size })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  ytQueue = job.catch(() => {})
  return job
}

// ---------- Übersetzer (ohne API-Key) ----------
const LANG_ALIASES = { jp: 'ja', cn: 'zh-CN', zh: 'zh-CN', kr: 'ko', gr: 'el', cz: 'cs', ua: 'uk', dk: 'da', se: 'sv', br: 'pt' }
const LANGS = new Set(
  ('af sq am ar hy az eu be bn bs bg ca ceb zh-cn zh-tw co hr cs da nl en eo et fi fr fy gl ka de el gu ht ha haw he iw ' +
    'hi hmn hu is ig id ga it ja jv kn kk km ko ku ky lo la lv lt lb mk mg ms ml mt mi mr mn my ne no ny ps fa pl pt pa ro ru ' +
    'sm gd sr st sn sd si sk sl so es su sw sv tl tg ta te th tr uk ur uz vi cy xh yi yo zu').split(' ')
)
const normLang = (l) => {
  const x = (l || '').toLowerCase()
  if (LANG_ALIASES[x]) return LANG_ALIASES[x]
  return x === 'zh-cn' ? 'zh-CN' : x === 'zh-tw' ? 'zh-TW' : x
}
const isLang = (l) => l.toLowerCase() === 'auto' || LANGS.has(normLang(l).toLowerCase())

async function translateText(text, from, to) {
  try {
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t' +
      `&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    const out = (data[0] || []).map((p) => p[0]).join('')
    if (out) return { text: out, from: data[2] || from }
  } catch (err) {
    console.error('translate (google):', err.message)
  }

  // Fallback: MyMemory (maximal ca. 500 Zeichen pro Anfrage)
  try {
    const pair = `${from === 'auto' ? 'Autodetect' : from}|${to}`
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=${encodeURIComponent(pair)}`
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    const data = await res.json()
    const out = data?.responseData?.translatedText
    if (out) return { text: out, from }
  } catch (err) {
    console.error('translate (mymemory):', err.message)
  }
  throw userError('Übersetzung fehlgeschlagen. Versuche es später erneut.')
}

// ---------- Geräte-Info ----------
// Das Format der Nachrichten-ID verrät, von welchem WhatsApp-Client sie stammt (Erfahrungswerte, keine Garantie)
function detectPlatform(id = '', slot) {
  if (/^BAE5[0-9A-F]{12}$/i.test(id)) return '🤖 Bot / Baileys (verknüpftes Gerät)'
  if (/^3EB0[0-9A-F]{36}$/i.test(id)) return '🤖 Bot / Baileys (verknüpftes Gerät)'
  if (/^3EB0[0-9A-F]{16,24}$/i.test(id)) return '🌐 WhatsApp Web / Desktop'
  if (/^3A.{18}$/.test(id)) return '🍎 iPhone (iOS)'
  // iPhone (auch WhatsApp Business): IDs mit Präfix 2A. 32 Zeichen lasse ich aus, die sind meist Android.
  if (/^2A[0-9A-F]+$/i.test(id) && id.length !== 32) return '🍎 iPhone (iOS)'
  if (/^3E.{20}$/.test(id)) return '🌐 WhatsApp Web'
  if (/^(.{21}|.{32})$/.test(id)) return '🤖 Android'
  if (/^(3F|.{18}$)/.test(id)) return '🖥️ WhatsApp Desktop'
  // Fallback über den Geräte-Slot: 0 = Haupt-Handy, alles andere = verknüpftes Gerät
  if (slot === '0') return '📱 Handy (Android oder iPhone)'
  if (slot !== undefined) return '💻 Verknüpftes Gerät (Web / Desktop / Tablet)'
  return '❓ unbekannt'
}

// Vorwahl -> Land (längste Übereinstimmung zuerst)
const COUNTRIES = {
  1: 'USA / Kanada', 7: 'Russland / Kasachstan', 20: 'Ägypten', 27: 'Südafrika', 30: 'Griechenland', 31: 'Niederlande',
  32: 'Belgien', 33: 'Frankreich', 34: 'Spanien', 36: 'Ungarn', 39: 'Italien', 40: 'Rumänien', 41: 'Schweiz',
  43: 'Österreich', 44: 'Großbritannien', 45: 'Dänemark', 46: 'Schweden', 47: 'Norwegen', 48: 'Polen', 49: 'Deutschland',
  51: 'Peru', 52: 'Mexiko', 53: 'Kuba', 54: 'Argentinien', 55: 'Brasilien', 56: 'Chile', 57: 'Kolumbien', 58: 'Venezuela',
  60: 'Malaysia', 61: 'Australien', 62: 'Indonesien', 63: 'Philippinen', 64: 'Neuseeland', 65: 'Singapur', 66: 'Thailand',
  81: 'Japan', 82: 'Südkorea', 84: 'Vietnam', 86: 'China', 90: 'Türkei', 91: 'Indien', 92: 'Pakistan', 93: 'Afghanistan',
  94: 'Sri Lanka', 95: 'Myanmar', 98: 'Iran', 212: 'Marokko', 213: 'Algerien', 216: 'Tunesien', 234: 'Nigeria', 254: 'Kenia',
  351: 'Portugal', 352: 'Luxemburg', 353: 'Irland', 354: 'Island', 355: 'Albanien', 358: 'Finnland', 359: 'Bulgarien',
  370: 'Litauen', 371: 'Lettland', 372: 'Estland', 380: 'Ukraine', 381: 'Serbien', 385: 'Kroatien', 386: 'Slowenien',
  387: 'Bosnien und Herzegowina', 420: 'Tschechien', 421: 'Slowakei', 961: 'Libanon', 962: 'Jordanien', 964: 'Irak',
  966: 'Saudi-Arabien', 971: 'Vereinigte Arabische Emirate', 972: 'Israel',
}
const countryOf = (num) => {
  for (const len of [3, 2, 1]) {
    const c = COUNTRIES[num.slice(0, len)]
    if (c) return c
  }
  return null
}

// Anbieter-Schätzung nach Nummernblock (nur DE und AT). Nach einer Rufnummernmitnahme kann das falsch sein.
const CARRIER_BLOCKS = {
  49: {
    151: 'Telekom', 160: 'Telekom', 170: 'Telekom', 171: 'Telekom', 175: 'Telekom',
    152: 'Vodafone', 162: 'Vodafone', 172: 'Vodafone', 173: 'Vodafone', 174: 'Vodafone',
    157: 'O2 (Telefónica)', 159: 'O2 (Telefónica)', 163: 'O2 (Telefónica)', 176: 'O2 (Telefónica)',
    177: 'O2 (Telefónica)', 178: 'O2 (Telefónica)', 179: 'O2 (Telefónica)',
  },
  43: {
    650: 'Drei', 660: 'Drei', 688: 'Drei', 699: 'Drei',
    664: 'A1', 680: 'A1 (bob)', 681: 'A1 (yesss!)',
    676: 'Magenta',
  },
}
const carrierOf = (num) => {
  const cc = num.startsWith('49') ? 49 : num.startsWith('43') ? 43 : null
  return cc ? CARRIER_BLOCKS[cc][num.slice(String(cc).length, String(cc).length + 3)] || null : null
}

// Online-Abfrage über Veriphone, bei Fehler oder ohne Key Fallback auf die Block-Schätzung
const HAS_KEY = !!VERIPHONE_KEY && !VERIPHONE_KEY.startsWith('HIER_')
const carrierCache = new Map()

async function lookupCarrier(number) {
  if (carrierCache.has(number)) return carrierCache.get(number)
  let result = null

  if (HAS_KEY) {
    try {
      const url = `https://api.veriphone.io/v2/verify?phone=${encodeURIComponent('+' + number)}&key=${VERIPHONE_KEY}`
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
      const d = await res.json()
      if (DEBUG) console.log('veriphone:', d)
      if (d?.carrier) result = { name: d.carrier, type: d.phone_type, source: 'online' }
    } catch (err) {
      console.error('carrier lookup:', err.message)
    }
  }

  if (!result) {
    const guess = carrierOf(number)
    if (guess) result = { name: guess, source: 'geschätzt' }
  }

  if (result) carrierCache.set(number, result)
  return result
}

// ---------- Ban-Check & Einspruch (baron0.com) ----------
const BANCHECK_API_BASE = 'https://baron0.com'

// Feldname für den Einspruchstext in der API (laut Doku anpassen: message / text / reason)
const APPEAL_FIELD = 'message'
// Kurzer, sachlicher Text. {NUMBER} wird durch die Nummer ersetzt.
const APPEAL_TEXT =
  'Hello WhatsApp Support, my number {NUMBER} was banned. I believe this is a mistake and I did not knowingly ' +
  'violate the Terms of Service. Please review my account and restore access. Thank you.'

// Pro Nummer nur ein Einspruch pro Stunde (kein Dauerfeuer)
const APPEAL_COOLDOWN_MS = 60 * 60_000
const appealCooldown = new Map()

const toApiNumber = (raw) => {
  const digits = String(raw || '').replace(/[^0-9]/g, '')
  return digits.length >= 6 ? '+' + digits : null
}

function banErrorText(status, body) {
  if (body && typeof body === 'object') {
    const msg = body.detail || body.title || body.error || body.message
    if (msg) return typeof msg === 'string' ? msg : JSON.stringify(msg)
    return `HTTP ${status} — ${JSON.stringify(body).slice(0, 300)}`
  }
  return `HTTP ${status}${body ? ' — ' + String(body).slice(0, 300) : ''}`
}

// timeout einstellbar, Statuscode hängt am Fehler (404 beim Appeal-Status wird so erkannt)
async function bancheckApi(method, endpoint, payload, timeout = 30_000) {
  if (!BANCHECK_KEY || BANCHECK_KEY.startsWith('HIER_')) {
    throw userError('Kein Ban-Check-Key eingetragen (BANCHECK_KEY oben in der Datei).')
  }
  const url = new URL(BANCHECK_API_BASE + endpoint)
  const opts = { method, headers: { Authorization: 'Bearer ' + BANCHECK_KEY }, signal: AbortSignal.timeout(timeout) }
  if (method === 'GET') {
    for (const [k, v] of Object.entries(payload || {})) url.searchParams.set(k, v)
  } else {
    opts.headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(payload)
  }
  const res = await fetch(url, opts)
  const raw = await res.text()
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    body = raw
  }
  if (!res.ok) {
    console.error('[bancheck] HTTP', res.status, endpoint, JSON.stringify(body))
    throw Object.assign(userError(banErrorText(res.status, body)), { statusCode: res.status })
  }
  console.log('[bancheck] API-Antwort:', JSON.stringify(body))
  return body
}

// Bulk-Check + Appeal-Status parallel, Ergebnis zusammenführen
async function checkPhoneStatus(number) {
  const digits = number.replace(/\D/g, '')
  const [bulkRes, appealRes] = await Promise.allSettled([
    bancheckApi('POST', '/api/v2/bulk-check', { numbers: [number] }, 60_000).then((b) =>
      (b.results || []).find((i) => String(i.number || '').replace(/\D/g, '') === digits) || null
    ),
    bancheckApi('GET', '/api/v2/appeal-status', { phone: number }).catch((e) => {
      if (e.statusCode === 404) return null
      throw e
    }),
  ])

  const result = bulkRes.status === 'fulfilled' ? bulkRes.value : null
  const appeal = appealRes.status === 'fulfilled' ? appealRes.value : null
  const OK = ['NOT_BANNED', 'UNBANNED', 'OK']
  const rStatus = String(result?.status || '').toUpperCase()
  const aStatus = String(appeal?.status || '').trim().toUpperCase().replace(/[\s-]+/g, '_')

  const hasStatus =
    typeof result?.banned === 'boolean' || ['BANNED', ...OK].includes(rStatus) || ['BANNED', ...OK].includes(aStatus)
  if (!hasStatus) {
    const errs = [bulkRes, appealRes].filter((x) => x.status === 'rejected').map((x) => x.reason?.message).filter(Boolean)
    throw userError(errs.join(' | ') || 'Ban-Check lieferte keinen gültigen Status.')
  }

  const inReview = aStatus.includes('REVIEW') || ['PENDING', 'SUBMITTED'].includes(aStatus)
  const appealNotBanned = OK.includes(aStatus)
  const banned =
    aStatus === 'BANNED' || inReview || (!appealNotBanned && (result?.banned === true || rStatus === 'BANNED'))

  return { banned: banned && !appealNotBanned, inReview, result: result || {}, appeal }
}

const fmtBerlin = (t) =>
  t && Number.isFinite(Date.parse(t)) ? new Date(t).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : null

// Ban-Art aus der API-Antwort ableiten (alle Felder durchsuchen, nicht nur "reason")
function flattenObj(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v && typeof v === 'object') flattenObj(v, prefix + k + '.', out)
    else out.push([prefix + k, v])
  }
  return out
}

// verbose = true: bei unbekannter Ban-Art die Rohdaten der API mit anzeigen
function describeBan(r, verbose = false) {
  const root = r && typeof r.result === 'object' && r.result ? r.result : r || {}
  const flat = flattenObj(root)
  const isTrue = (v) => v === true || v === 1 || String(v).toLowerCase() === 'true'
  const text = flat
    .filter(([, v]) => typeof v === 'string')
    .map(([, v]) => v)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ') // "hard_ban" -> "hard ban"
  const flagOn = (re) => flat.some(([k, v]) => re.test(k) && isTrue(v))

  // Gebannt oder nicht? Erst das Feld "banned", sonst aus den Textwerten
  const bannedField = flat.find(([k]) => /(^|\.)(is_?)?banned$/i.test(k))
  const banned = bannedField
    ? isTrue(bannedField[1])
    : /\bban(ned)?\b|gebannt/.test(text) && !/unban|not banned|no ban|nicht gebannt|clean/.test(text)
  if (!banned) return '✅ Unban (nicht gebannt)'

  // Beim Einzel-Check: Grund und Einspruch-Möglichkeit mit anzeigen
  const why = root.violation_label ? `\n📜 Grund: ${root.violation_label}` : ''
  const appealInfo =
    typeof root.in_app_ban_appeal === 'boolean' ? `\n📨 In-App-Einspruch: ${root.in_app_ban_appeal ? 'ja' : 'nein'}` : ''
  const note = verbose ? why + appealInfo : ''
  const raw = `\n_API: ${JSON.stringify(root).slice(0, 200)}_`

  // "not permanent" / "nicht dauerhaft" darf nicht als Perma zählen
  const NEG_PERM = /(not|non|kein\w*|nicht)[\s_-]*(permanent|perma|dauerhaft)/
  const negPerm = NEG_PERM.test(text)
  const clean = text.replace(new RegExp(NEG_PERM.source, 'g'), ' ')

  // Ablauf/Dauer vorhanden (z. B. expires, remaining, until, duration, hours) = zeitlich begrenzt
  const dur = flat.find(
    ([k, v]) =>
      /expire|until|remain|duration|seconds|hours|minutes|retry|lift|unban.?(at|in|time)/i.test(k) &&
      v !== null && v !== '' && v !== false && v !== 0
  )
  const durText = dur ? ` (${dur[0].split('.').pop()}: ${dur[1]})` : ''

  const spam = flagOn(/spam/i) || /spam/.test(clean)
  const permFlag = flagOn(/(^|\.|_)(perm(anent)?|hard)(_?ban(ned)?)?$/i)
  const permText = /\bperm(anent(ly)?|a)?\b|\bforever\b|\blifetime\b|\bdauerhaft\b|\bhard\b/.test(clean)
  const temp = negPerm || !!dur || flagOn(/temp|soft/i) || /\btemp\w*|\bsoft\b|vor.?übergehend|restrict/.test(clean)
  const hard = permFlag || (permText && !temp)

  if (spam && hard) return '📛⛔ Spam-Ban (Hard / Perma)' + note
  if (spam && temp) return `📛⏳ Spam-Ban (temporär${durText ? ',' + durText.slice(2, -1) : ''})` + note
  if (spam) return '📛 Spam-Ban' + note
  if (hard) return '⛔ Hard-Ban (Perma)' + note
  if (root.mod_ban === true || /\bmod ban\b|moderat/.test(clean)) return '🛡️ Mod-Ban' + note
  if (temp) return '⏳ Temporärer Ban' + durText + note

  return '🚫 Gebannt (Art unbekannt)' + note + (verbose ? raw : '')
}

function appealStatusLabel(s) {
  const v = String(s || '').toUpperCase()
  if (/IN_REVIEW|REVIEW/.test(v)) return '🔍 In Prüfung'
  if (/PENDING|SUBMIT|QUEUE|WAIT/.test(v)) return '⏳ Eingereicht – wartet'
  if (/REJECT|DENIED|DECLIN|FAIL/.test(v)) return '❌ Abgelehnt'
  if (/APPROV|ACCEPT|UNBAN|GRANT|SUCCESS/.test(v)) return '✅ Entsperrt'
  return v ? '📡 ' + v : '❔ Unbekannt'
}

function describeAppeal(r) {
  const res = r && typeof r.result === 'object' && r.result ? r.result : r || {}
  return [
    `⚔️ Status: *${appealStatusLabel(res.status || res.state)}*`,
    ...(res.ticket_id ? [`🎫 Ticket: *${res.ticket_id}*`] : []),
    ...(res.reason ? [`📜 Grund: ${res.reason}`] : []),
    ...(res.reason_url ? [`🔗 ${res.reason_url}`] : []),
  ]
}

// ---------- Reaktions-Gifs (otakugifs.xyz / nekos.best) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Hinweis: "kick" heißt hier "tritt", weil !kick in Gruppen schon zum Entfernen von Mitgliedern dient
const REACTION_COMMANDS = {
  throw:  { emoji: '🤾', verb: 'wirft',                  apiReaction: 'throw' },
  slap:   { emoji: '👋', verb: 'verpasst eine Ohrfeige',  apiReaction: 'slap' },
  hug:    { emoji: '🤗', verb: 'umarmt',                  apiReaction: 'hug' },
  kiss:   { emoji: '😘', verb: 'küsst',                   apiReaction: 'kiss' },
  pat:    { emoji: '🤚', verb: 'tätschelt',               apiReaction: 'pat' },
  poke:   { emoji: '👉', verb: 'pikst',                   apiReaction: 'poke' },
  cuddle: { emoji: '🥰', verb: 'kuschelt mit',            apiReaction: 'cuddle' },
  bite:   { emoji: '😬', verb: 'beißt',                   apiReaction: 'bite' },
  punch:  { emoji: '🥊', verb: 'verpasst einen Schlag',   apiReaction: 'punch' },
  sleep:  { emoji: '😴', verb: 'schläft ein neben',       apiReaction: 'sleep' },
  angrystare: { emoji: '😠', verb: 'starrt wütend' },
  bleh:       { emoji: '😝', verb: 'streckt die Zunge raus' },
  confused:   { emoji: '😕', verb: 'ist verwirrt' },
  cry:        { emoji: '😭', verb: 'weint wegen' },
  evillaugh:  { emoji: '😈', verb: 'lacht böse' },
  facepalm:   { emoji: '🤦', verb: 'macht einen Facepalm' },
  happy:      { emoji: '😊', verb: 'ist glücklich' },
  laugh:      { emoji: '😂', verb: 'lacht' },
  mad:        { emoji: '😡', verb: 'ist sauer' },
  nuzzle:     { emoji: '🥺', verb: 'schmiegt sich an' },
  no:         { emoji: '🙅', verb: 'sagt Nein' },
  nosebleed:  { emoji: '🩸', verb: 'hat Nasenbluten' },
  sad:        { emoji: '😢', verb: 'ist traurig' },
  scared:     { emoji: '😱', verb: 'hat Angst' },
  shout:      { emoji: '📢', verb: 'schreit' },
  shy:        { emoji: '🙈', verb: 'ist schüchtern' },
  sneeze:     { emoji: '🤧', verb: 'niest' },
  surprised:  { emoji: '😲', verb: 'ist überrascht' },
  tired:      { emoji: '😴', verb: 'ist müde' },
  yes:        { emoji: '🙆', verb: 'sagt Ja' },
  love:     { emoji: '❤️', verb: 'liebt',             apiReaction: 'love' },
  blush:    { emoji: '😳', verb: 'wird rot wegen',    apiReaction: 'blush' },
  handhold: { emoji: '🤝', verb: 'hält die Hand von', apiReaction: 'handhold' },
  lick:     { emoji: '👅', verb: 'leckt',             apiReaction: 'lick' },
  nervous:  { emoji: '😅', verb: 'ist nervös wegen',  apiReaction: 'nervous' },

  kill:      { emoji: '☠️', verb: 'erledigt',            source: 'neko', nekoCategory: 'punch' },
  yeet:      { emoji: '🚀', verb: 'yeetet',               source: 'neko', nekoCategory: 'yeet' },
  nuke:      { emoji: '☢️', verb: 'nukt',                 source: 'neko', nekoCategory: 'punch' },
  banish:    { emoji: '🌀', verb: 'verbannt',             source: 'neko', nekoCategory: 'wave' },
  stab:      { emoji: '🗡️', verb: 'durchbohrt',           source: 'neko', nekoCategory: 'punch' },
  smash:     { emoji: '🔨', verb: 'zerschmettert',        source: 'neko', nekoCategory: 'punch' },
  vaporize:  { emoji: '💥', verb: 'pulverisiert',         source: 'neko', nekoCategory: 'punch' },
  choke:     { emoji: '🫳', verb: 'würgt',                source: 'neko', nekoCategory: 'bite' },
  tritt:     { emoji: '🦵', verb: 'verpasst einen Tritt', source: 'neko', nekoCategory: 'kick' },
  spin:      { emoji: '🌪️', verb: 'wirbelt herum',        source: 'neko', nekoCategory: 'dance' },
  facepalm2: { emoji: '🤦', verb: 'macht einen Facepalm', source: 'neko', nekoCategory: 'facepalm' },
  glare:     { emoji: '👀', verb: 'starrt böse an',       source: 'neko', nekoCategory: 'stare' },
  smirk:     { emoji: '😏', verb: 'grinst süffisant',     source: 'neko', nekoCategory: 'smug' },
  cry2:      { emoji: '😭', verb: 'heult wegen',          source: 'neko', nekoCategory: 'cry' },
  highfive:  { emoji: '🙌', verb: 'gibt ein High Five',   source: 'neko', nekoCategory: 'highfive' },
  dance:     { emoji: '💃', verb: 'tanzt mit',            source: 'neko', nekoCategory: 'dance' },
}

async function getReactionGifUrl(reaction) {
  const res = await fetch(`https://api.otakugifs.xyz/gif?reaction=${reaction}`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`otakugifs API-Fehler: ${res.status}`)
  const data = await res.json()
  return data.url
}

async function getNekoGifUrl(category) {
  const res = await fetch(`https://nekos.best/api/v2/${category}`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`Neko-API-Fehler: ${res.status}`)
  const data = await res.json()
  if (!data.results?.length) throw new Error('Keine Neko-API-Treffer gefunden')
  return data.results[Math.floor(Math.random() * data.results.length)].url
}

const getGifUrl = (name, config) =>
  config.source === 'neko' ? getNekoGifUrl(config.nekoCategory || name) : getReactionGifUrl(config.apiReaction || name)

// Lädt das Gif und wandelt es mit ffmpeg in MP4 um (WhatsApp spielt Gifs als MP4 ab)
async function gifToMp4(gifUrl) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
  try {
    const res = await fetch(gifUrl, { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`Gif-Download fehlgeschlagen: ${res.status}`)
    const gifPath = path.join(dir, 'in.gif')
    const mp4Path = path.join(dir, 'out.mp4')
    writeFileSync(gifPath, Buffer.from(await res.arrayBuffer()))

    try {
      await run(
        'ffmpeg',
        ['-y', '-i', gifPath, '-movflags', 'faststart', '-pix_fmt', 'yuv420p', '-vf', "scale='trunc(min(480,iw)/2)*2':'-2'", mp4Path],
        { timeout: 60_000, maxBuffer: 50 * 1024 * 1024 }
      )
    } catch (err) {
      if (err.code === 'ENOENT') throw userError('ffmpeg ist nicht installiert (pkg install ffmpeg).')
      throw err
    }
    return await readFile(mp4Path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------- Sticker ----------
async function toStickerWebp(buffer, animated) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
  try {
    const input = path.join(dir, 'in')
    const out = path.join(dir, 'out.webp')
    writeFileSync(input, buffer)
    const fit =
      'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
    // Animierte Sticker dürfen ca. 500 KB groß sein: bei Bedarf stärker komprimieren
    for (const quality of animated ? [50, 30, 15] : [80]) {
      const args = animated
        ? ['-y', '-t', '6', '-i', input, '-vf', `fps=12,${fit}`, '-an', '-loop', '0']
        : ['-y', '-i', input, '-vf', fit, '-frames:v', '1']
      try {
        await run('ffmpeg', [...args, '-c:v', 'libwebp', '-q:v', String(quality), out], { timeout: 90_000 })
      } catch (err) {
        if (err.code === 'ENOENT') throw userError('ffmpeg ist nicht installiert (pkg install ffmpeg).')
        console.error('sticker ffmpeg:', err.stderr || err.message)
        throw userError('Sticker konnte nicht erstellt werden.')
      }
      const webp = await readFile(out)
      if (!animated || webp.length <= 500 * 1024) return webp
    }
    throw userError('Video zu groß für einen Sticker. Nimm ein kürzeres.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Text -> Sticker (weiße Schrift auf dunklem Feld)
const FONTS = [
  process.env.STICKER_FONT,
  '/system/fonts/Roboto-Regular.ttf',
  '/system/fonts/DroidSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
]

async function textToStickerWebp(text) {
  const font = FONTS.find((f) => f && existsSync(f))
  if (!font) throw userError('Keine Schrift gefunden. Setze STICKER_FONT auf eine .ttf-Datei.')

  // Schrift verkleinern, bis der umgebrochene Text passt
  let size = 76
  let lines
  for (;;) {
    const width = Math.floor(460 / (size * 0.6))
    lines = []
    for (const paragraph of text.split('\n')) {
      let line = ''
      for (let word of paragraph.split(/\s+/)) {
        while (word.length > width) {
          if (line) lines.push(line)
          line = ''
          lines.push(word.slice(0, width))
          word = word.slice(width)
        }
        if (line && line.length + word.length + 1 > width) {
          lines.push(line)
          line = word
        } else line = line ? `${line} ${word}` : word
      }
      lines.push(line)
    }
    if (lines.length * size * 1.25 <= 460 || size <= 24) break
    size -= 4
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
  try {
    const textFile = path.join(dir, 'text.txt')
    const out = path.join(dir, 'out.webp')
    writeFileSync(textFile, lines.join('\n'))
    const draw = `drawtext=fontfile=${font}:textfile=${textFile}:expansion=none:fontcolor=white:fontsize=${size}:x=(w-text_w)/2:y=(h-text_h)/2`
    await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x111111:s=512x512', '-vf', draw, '-frames:v', '1', '-c:v', 'libwebp', out], { timeout: 60_000 })
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Tonspur eines Videos für Sound-Sticker (Ogg Opus). null, wenn das Video keinen Ton hat
async function toStickerSound(buffer) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-'))
  try {
    const input = path.join(dir, 'in')
    const out = path.join(dir, 'out.ogg')
    writeFileSync(input, buffer)
    await run('ffmpeg', ['-y', '-t', '6', '-i', input, '-vn', '-ac', '1', '-c:a', 'libopus', '-b:a', '48k', out], { timeout: 60_000 })
    return await readFile(out)
  } catch (err) {
    console.log('sticker ton: keine Tonspur oder Fehler:', err.code || err.message.slice(0, 100))
    return null
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Paketname und Autor in die WebP-Datei schreiben
async function setStickerInfo(webp, pack, author) {
  let WebP
  try {
    WebP = (await import('node-webpmux')).default
  } catch {
    throw userError('Paket fehlt: npm i node-webpmux')
  }
  const json = Buffer.from(
    JSON.stringify({ 'sticker-pack-id': 'kirito-bot', 'sticker-pack-name': pack, 'sticker-pack-publisher': author, emojis: ['⚔️'] })
  )
  const head = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0, 0, 0, 0x01, 0, 0x41, 0x57, 0x07, 0, 0, 0, 0, 0, 0x16, 0, 0, 0])
  head.writeUInt32LE(json.length, 14)
  const img = new WebP.Image()
  await img.load(webp)
  img.exif = Buffer.concat([head, json])
  return await img.save(null)
}

// LID -> Telefonnummer (null, wenn unbekannt)
async function resolvePn(sock, jid) {
  try {
    if (!jid || !jid.endsWith('@lid')) return jid
    return (await sock.signalRepository?.lidMapping?.getPNForLID(jid)) || null
  } catch {
    return null
  }
}

// true = Kopplung wurde wirklich abgeschlossen
const isPaired = (dir) => {
  try {
    return !!JSON.parse(readFileSync(path.join(dir, 'auth', 'creds.json'), 'utf8')).account
  } catch {
    return false
  }
}

// Per Befehl (!newsession) gestartete Sessions: id -> Session
const liveSessions = new Map()
// Abgemeldete/gestoppte Sessions aus der Liste werfen
const pruneLive = () => {
  for (const [k, v] of liveSessions) if (v.status === 'stopped') liveSessions.delete(k)
}

/**
 * Eine WhatsApp-Session. Jede Session hat eigene Anmeldedaten, Sudo-Liste und Einstellungen.
 * Besitzer der Session ist die verknüpfte Nummer selbst.
 *
 * onEvent(type, data):
 *   'pairing'     { code }    Kopplungscode zum Eingeben in WhatsApp
 *   'open'        { number }  Verbunden
 *   'logout'      {}          In WhatsApp abgemeldet
 *   'pair-failed' {}          Kopplung nicht abgeschlossen
 *
 * registry (optional, vom Manager): { add(entry, session), drop(id), list(parentId), remove(id) }
 *   Damit merkt sich der Manager Sessions, die per !newsession erstellt wurden.
 */
export function createSession({ id, dir, phone, onEvent = () => {}, registry = null, android = false }) {
  const authDir = path.join(dir, 'auth')
  // Neue Sessions landen neben dieser (gleicher Oberordner), oder in SESSIONS_DIR
  const SESSIONS_DIR = process.env.SESSIONS_DIR || path.dirname(dir)
  const sudoFile = path.join(dir, 'sudo.json')
  const settingsFile = path.join(dir, 'settings.json')
  mkdirSync(dir, { recursive: true })

  const startedAt = Date.now() / 1000
  let sock = null
  let stopped = false
  let status = 'starting'
  let number = ''
  let pairingRequested = false
  let onlineTimer, reconnectTimer, pairTimer

  // ---------- Besitzer: die verknüpfte Nummer (Nummer + LID) ----------
  const OWNER_IDS = new Set()
  const addOwner = (v) => {
    if (v) OWNER_IDS.add(bare(v))
  }

  // ---------- Sudo-Liste: dürfen ALLES verwalten (der Session-Besitzer muss selbst aufpassen) ----------
  let sudoSet = new Set()
  try {
    if (existsSync(sudoFile)) sudoSet = new Set(JSON.parse(readFileSync(sudoFile, 'utf8')))
  } catch (err) {
    console.error(`[${id}] sudo.json:`, err.message)
  }
  const saveSudo = () => writeFileSync(sudoFile, JSON.stringify([...sudoSet], null, 2))

  // ---------- Einstellungen ----------
  const scoped = () => ({ groups: false, private: false, chats: [] })
  let settings = {
    public: false,
    online: false,
    autoread: scoped(),
    autotyping: scoped(),
    antilink: {}, // { [gruppenJid]: 'delete' | 'kick' }
    mutes: {}, // { [gruppenJid]: [{ jid, ids, until }] }
  }
  try {
    if (existsSync(settingsFile)) settings = { ...settings, ...JSON.parse(readFileSync(settingsFile, 'utf8')) }
  } catch (err) {
    console.error(`[${id}] settings.json:`, err.message)
  }
  const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2))
  // Eigenes Präfix dieser Session (überdeckt das globale)
  let PREFIX = settings.prefix || DEFAULT_PREFIX

  const featureOn = (feature, jid) => {
    const f = settings[feature]
    return f.chats.includes(jid) || (jid.endsWith('@g.us') ? f.groups : f.private)
  }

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

  // Merkt sich die IDs eigener Antworten, damit der Bot nie auf sich selbst reagiert
  const VO_MAX_ITEMS = 30
  const VO_MAX_BYTES = 40 * 1024 * 1024
  const voCache = new Map()

  const viewOnceOf = (message) => {
    const m = message || {}
    const wrapped = m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message || m.viewOnceMessage?.message
    const src = wrapped || normalizeMessageContent(message) || {}
    const type = ['imageMessage', 'videoMessage', 'audioMessage'].find((t) => src[t])
    const media = type && src[type]
    if (!media) {
      // Einmal-Text
      const text = src.extendedTextMessage?.text || src.conversation
      if (text && (wrapped || src.extendedTextMessage?.viewOnce)) return { type: 'text', media: { text } }
      return null
    }
    if (!(wrapped || media.viewOnce)) return null
    return { type, media }
  }

  const downloadMedia = async (type, media) => {
    const stream = await downloadContentFromMessage(media, type.replace('Message', ''))
    const chunks = []
    let size = 0
    for await (const c of stream) {
      size += c.length
      if (size > VO_MAX_BYTES) throw new Error('zu groß')
      chunks.push(c)
    }
    const buffer = Buffer.concat(chunks)
    if (!buffer.length) throw new Error('leer')
    return buffer
  }

  const cacheViewOnce = (msg) => {
    const vo = viewOnceOf(msg.message)
    if (!vo) {
      const keys = Object.keys(msg.message || {})
      if (keys.some((k) => /viewonce/i.test(k))) console.log(`[${id}] Einmalansicht erkannt, aber ohne Medium. Felder: ${keys.join(',')}`)
      return
    }
    if (!msg.key?.id || voCache.has(msg.key.id)) return
    console.log(`[${id}] Einmalansicht erkannt: ${msg.key.id} fromMe=${!!msg.key.fromMe} Felder: ${Object.keys(vo.media).join(',')}`)
    const { type, media } = vo
    if (type === 'text') {
      voCache.set(msg.key.id, Promise.resolve({ type, text: media.text }))
      if (voCache.size > VO_MAX_ITEMS) voCache.delete(voCache.keys().next().value)
      return
    }
    const job = downloadMedia(type, media)
      .then((buffer) => {
        console.log(`[${id}] Einmalansicht gespeichert: ${msg.key.id} (${type.replace('Message', '')}, ${Math.round(buffer.length / 1024)} KB)`)
        return { type, buffer, caption: media.caption || '', mimetype: media.mimetype, ptt: !!media.ptt }
      })
      .catch((err) => {
        console.error(`[${id}] Einmalansicht zwischenspeichern:`, err.message, '| Felder:', Object.keys(media).join(','))
        voCache.delete(msg.key.id)
        return null
      })
    voCache.set(msg.key.id, job)
    if (voCache.size > VO_MAX_ITEMS) voCache.delete(voCache.keys().next().value)
  }

  // Ton von empfangenen Sound-Stickern (für !take)
  const stickerSounds = new Map()
  const cacheStickerSound = (msg) => {
    const audio = normalizeMessageContent(msg.message)?.stickerMessage?.audioMessage
    if (!audio) return
    stickerSounds.set(msg.key.id, audio)
    if (stickerSounds.size > 200) stickerSounds.delete(stickerSounds.keys().next().value)
  }

  const sentIds = new Set()
  async function send(s, jid, content, opts) {
    const sent = await s.sendMessage(jid, content, opts)
    if (sent?.key?.id) {
      sentIds.add(sent.key.id)
      if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value)
    }
    return sent
  }

  // ---------- Mute: Nachrichten stummgeschalteter Nutzer werden gelöscht ----------
  const MAX_MUTE_MS = 30 * 24 * 60 * 60_000

  function parseDuration(text) {
    const t = String(text || '').toLowerCase().replace(/\s+/g, '')
    if (!/^(\d+[smhd])+$/.test(t)) return null
    const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }
    let ms = 0
    for (const [, n, u] of t.matchAll(/(\d+)([smhd])/g)) ms += Number(n) * unit[u]
    return ms > 0 ? ms : null
  }

  function fmtDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000))
    const d = Math.floor(total / 86400)
    const h = Math.floor((total % 86400) / 3600)
    const m = Math.floor((total % 3600) / 60)
    const sec = total % 60
    const parts = []
    if (d) parts.push(`${d} Tg`)
    if (h) parts.push(`${h} Std`)
    if (m) parts.push(`${m} Min`)
    if (sec && !d && !h) parts.push(`${sec} Sek`)
    return parts.join(' ') || '0 Sek'
  }

  // Alle bekannten Kennungen (Nummer und LID) eines Nutzers
  async function idsOf(s, jid) {
    const ids = new Set([bare(jid)])
    try {
      const other = jid.endsWith('@lid') ? await resolvePn(s, jid) : await resolveLid(s, jid)
      if (other) ids.add(bare(other))
    } catch {}
    return ids
  }

  const berlin = (t) => new Date(t).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })

  // true = Nachricht stammt von einem stummen Nutzer und wurde gelöscht
  async function muteCheck(s, msg) {
    const jid = msg.key.remoteJid
    if (!jid?.endsWith('@g.us') || msg.key.fromMe) return false
    const list = settings.mutes[jid]
    if (!list?.length) return false

    const now = Date.now()
    const active = list.filter((m) => m.until > now)
    if (active.length !== list.length) {
      if (active.length) settings.mutes[jid] = active
      else delete settings.mutes[jid]
      saveSettings()
    }

    const senderIds = [msg.key.participant, msg.key.participantAlt].filter(Boolean).map(bare)
    if (!active.some((m) => m.ids.some((x) => senderIds.includes(x)))) return false

    try {
      await s.sendMessage(jid, { delete: msg.key })
    } catch (err) {
      console.error(`[${id}] mute löschen (Bot braucht Admin-Rechte):`, err.message)
    }
    return true
  }

  // ---------- Gruppenbefehle ----------
  const groupCommands = {
    hidetag: async (args, { sock, msg, jid }) => {
      const meta = await sock.groupMetadata(jid)
      const text = args.join(' ') || quotedText(msg) || '📢'
      await send(sock, jid, { text, mentions: meta.participants.map((p) => p.id) })
      await deleteQuietly(sock, jid, msg.key)
    },

    tagall: async (args, { sock, msg, jid }) => {
      const meta = await sock.groupMetadata(jid)
      const head = args.join(' ') || quotedText(msg) || 'Alle Spieler zu den Waffen!'
      const list = meta.participants.map((p) => `🗡️ @${bare(p.id)}`)
      await send(sock, jid, {
        text: frame('Ruf der Gilde', [`📢 ${head}`, '', ...list]),
        mentions: meta.participants.map((p) => p.id),
      })
    },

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

        kiritonuke: async (args, { sock, jid }) => {
      if (args.join(' ').toLowerCase() !== 'bestätigen') {
        return frame('⚠️ Boss-Raum', [
          '🗡️ _„Sobald ich beide Schwerter ziehe, gibt es kein Zurück.“_',
          '',
          '☠️ Skill: *STARBURST STREAM*',
          '🚪 Wirkung: Alle anderen Mitglieder werden entfernt',
          '🛡️ Verschont: Nur das Bot-Konto',
          '',
          '⚔️ Zum Entfesseln:',
          `› *${PREFIX}kiritonuke bestätigen*`,
        ])
      }

      const meta = await sock.groupMetadata(jid)
      const botIds = new Set([sock.user?.id, sock.user?.lid].filter(Boolean).map(bare))
      const targets = meta.participants
        .filter((p) => ![p.id, p.lid, p.phoneNumber].filter(Boolean).some((x) => botIds.has(bare(x))))
        .map((p) => p.id)

      if (!targets.length) return frame('Leeres Schlachtfeld', ['🌫️ Außer dem Bot-Konto ist niemand mehr hier.'])

      await send(sock, jid, { text: '⚔️⚔️ _STARBURST ... STREAM!_' })

      const results = await sock.groupParticipantsUpdate(jid, targets, 'remove')
      const removed = results.filter((r) => String(r.status) === '200').length
      const failed = targets.length - removed
      const filled = Math.round((removed / targets.length) * 10)

      return frame(failed ? 'Kampf beendet' : '🏆 Congratulations', [
        '💥 *16-Treffer-Combo ausgeführt!*',
        '',
        `${'🟦'.repeat(filled)}${'⬛'.repeat(10 - filled)}`,
        `🚪 Entfernt: *${removed}/${targets.length}*`,
        ...(failed
          ? [`🛡️ Überlebt: *${failed}*`, '_Prüfe die Gruppenrechte des Bots._']
          : ['✨ _Alle Gegner in Polygone zerfallen._']),
      ])
    },

    link: async (args, { sock, jid }) => {
      const code = await sock.groupInviteCode(jid)
      return frame('Einladung', [`🔗 https://chat.whatsapp.com/${code}`])
    },

    revoke: async (args, { sock, jid }) => {
      const code = await sock.groupRevokeInvite(jid)
      return frame('Neuer Schlüssel', ['♻️ Link zurückgesetzt:', `🔗 https://chat.whatsapp.com/${code}`])
    },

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

    getgpp: async (args, { sock, msg, jid }) => {
      let url = null
      try {
        url = await sock.profilePictureUrl(jid, 'image')
      } catch {}
      if (!url) return warn('Diese Gruppe hat kein Gruppenbild.')

      const meta = await sock.groupMetadata(jid)
      await send(sock, jid, { image: { url }, caption: frame('Gruppenbild', [`🏰 ${meta.subject}`]) }, { quoted: msg })
    },

    del: async (args, { sock, msg, jid }) => {
      const info = ctxInfo(msg)
      if (!info?.stanzaId) return warn('Antworte auf die Nachricht, die gelöscht werden soll.')
      const mine = [bare(sock.user?.id), bare(sock.user?.lid)].includes(bare(info.participant))
      await sock.sendMessage(jid, {
        delete: { remoteJid: jid, fromMe: mine, id: info.stanzaId, participant: info.participant },
      })
      await deleteQuietly(sock, jid, msg.key)
    },

    // !mute @person 30m — Nachrichten werden gelöscht. Zeiten: 30s, 10m, 2h, 1d, 1h30m (max. 30 Tage)
    mute: async (args, { sock, msg, jid }) => {
      const timeArg = args.find((a) => parseDuration(a))
      const ms = timeArg ? parseDuration(timeArg) : null
      if (!ms) {
        return warn(`Nutzung: ${PREFIX}mute @person 30m\nAuch als Antwort auf eine Nachricht.\nZeiten: 30s, 10m, 2h, 1d, 1h30m (max. 30 Tage)`)
      }
      if (ms > MAX_MUTE_MS) return warn('Die Zeit ist zu lang (maximal 30 Tage).')

      const targets = getTargets(msg, args.filter((a) => a !== timeArg))
      if (!targets.length) return NO_TARGET

      const meta = await sock.groupMetadata(jid)
      const botIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(bare)
      const botIsAdmin = meta.participants.some(
        (p) => p.admin && [p.id, p.lid, p.phoneNumber].filter(Boolean).map(bare).some((x) => botIds.includes(x))
      )

      const until = Date.now() + ms
      let list = (settings.mutes[jid] || []).filter((m) => m.until > Date.now())
      const done = []
      const skipped = []
      for (const t of targets) {
        const ids = await idsOf(sock, t)
        if ([...ids].some((x) => OWNER_IDS.has(x) || sudoSet.has(x) || botIds.includes(x))) {
          skipped.push(t)
          continue
        }
        list = list.filter((m) => !m.ids.some((x) => ids.has(x)))
        list.push({ jid: t, ids: [...ids], until })
        done.push(t)
      }
      if (!done.length) return warn('Besitzer, Sudo-Nutzer und der Bot selbst können nicht stummgeschaltet werden.')

      settings.mutes[jid] = list
      saveSettings()

      await send(
        sock,
        jid,
        {
          text: frame('Stumm', [
            ...done.map((t) => `🔇 @${bare(t)}`),
            `⏱️ Dauer: *${fmtDuration(ms)}*`,
            `🕒 Bis: ${berlin(until)}`,
            ...(skipped.length ? [`⚠️ Übersprungen (Besitzer, Sudo oder Bot): ${skipped.length}`] : []),
            ...(botIsAdmin ? [] : ['⚠️ Der Bot ist kein Admin und kann keine Nachrichten löschen.']),
          ]),
          mentions: done,
        },
        { quoted: msg }
      )
    },

    unmute: async (args, { sock, msg, jid }) => {
      const list = settings.mutes[jid] || []
      if ((args[0] || '').toLowerCase() === 'all') {
        delete settings.mutes[jid]
        saveSettings()
        return ok(`${list.length} Stummschaltung(en) aufgehoben.`)
      }
      const targets = getTargets(msg, args)
      if (!targets.length) return NO_TARGET

      const wanted = new Set()
      for (const t of targets) for (const x of await idsOf(sock, t)) wanted.add(x)
      const rest = list.filter((m) => !m.ids.some((x) => wanted.has(x)))
      const removed = list.length - rest.length
      if (rest.length) settings.mutes[jid] = rest
      else delete settings.mutes[jid]
      saveSettings()
      return removed ? frame('Entstummt', [`🔊 ${removed} Nutzer dürfen wieder schreiben.`]) : warn('Diese Person war nicht stummgeschaltet.')
    },

    mutelist: async (args, { sock, msg, jid }) => {
      const now = Date.now()
      const list = (settings.mutes[jid] || []).filter((m) => m.until > now)
      if (!list.length) return frame('Stumm-Liste', ['Niemand ist stummgeschaltet.'])
      await send(
        sock,
        jid,
        {
          text: frame('Stumm-Liste', list.map((m) => `🔇 @${bare(m.jid)} — noch ${fmtDuration(m.until - now)}`)),
          mentions: list.map((m) => m.jid),
        },
        { quoted: msg }
      )
    },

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
        '_Admins, Besitzer und Sudo sind ausgenommen. Der Bot braucht Admin-Rechte._',
      ])
    },
  }

  const GROUP_ONLY = new Set(Object.keys(groupCommands))

  // Leer = Besitzer UND Sudo dürfen alles. Hier Befehle eintragen, die nur der Besitzer darf.
  const OWNER_ONLY = new Set(['newsession', 'addsession', 'sessions', 'delsession', 'setpname', 'setwaname', 'username', 'kiritonuke', 'prefix', 'backup', 'todo'])

  // Das dürfen Fremde im öffentlichen Modus
    const PUBLIC_ALLOWED = new Set(['menu', 'help', 'ping', 'time', 'echo', 'play', 'video', 'ytmp3', 'ytmp4', 'translate', 'tr', 'groupinfo', 'getpp', 'getgpp', 'sticker', 's', 'take'])

  // ---------- Reaktions-Befehle (!hug @person, oder als Antwort auf eine Nachricht) ----------
  const reactionCommand = (name) => async (args, { sock, msg, jid, role }) => {
    const config = REACTION_COMMANDS[name]
    const isGroup = jid.endsWith('@g.us')
    const me = `${bare(sock.user?.id)}@s.whatsapp.net`

    const sender = msg.key.fromMe ? me : isGroup ? msg.key.participant : jid
    // Im Privatchat ohne Markierung ist das Ziel der jeweils andere
    const target = getTargets(msg, args)[0] || (isGroup ? null : msg.key.fromMe ? jid : me)
    if (!target || !sender) {
      return warn(`Wen meinst du? Markiere jemanden oder antworte auf dessen Nachricht mit ${PREFIX}${name}`)
    }

    let mp4
    try {
      mp4 = await gifToMp4(await getGifUrl(name, config))
    } catch (err) {
      console.error(`[${id}] ${name}:`, err.message)
      throw err.user ? err : userError("Konnte gerade kein Gif holen, versuch's gleich nochmal.")
    }

    // Fremde im öffentlichen Modus: kurz "schreibt ..." anzeigen
    if (role === 'public') {
      try {
        await sock.sendPresenceUpdate('composing', jid)
        await sleep(1500)
        await sock.sendPresenceUpdate('paused', jid)
      } catch {}
    }

    await send(
      sock,
      jid,
      {
        video: mp4,
        gifPlayback: true,
        mimetype: 'video/mp4',
        caption: `${config.emoji} @${bare(sender)} ${config.verb} @${bare(target)}!`,
        mentions: [sender, target],
      },
      { quoted: msg }
    )
  }

  const reactionCommands = Object.fromEntries(Object.keys(REACTION_COMMANDS).map((n) => [n, reactionCommand(n)]))
  for (const n of Object.keys(REACTION_COMMANDS)) PUBLIC_ALLOWED.add(n)

  // ---------- Befehle ----------
    const commands = {
    help: () => {
      const p = PREFIX
      const box = (title, rows) => [`╭─「 ${title} 」`, ...rows.map((r) => `│ ${r}`), '╰───────────────']
      const cmd = (name, info) => `${p}${name} » ${info}`

      // Reaktionen: 4 pro Zeile
      const names = Object.keys(REACTION_COMMANDS)
      const reactions = []
      for (let i = 0; i < names.length; i += 4) reactions.push(names.slice(i, i + 4).map((n) => p + n).join(' '))

      return [
        '⚔️ *KIRITO-BOT* ⚔️',
        '_Der schwarze Schwertkämpfer_',
        `Präfix: *${p}*`,
        '',
        ...box('🗡️ *ALLGEMEIN*', [
          cmd('help', 'dieses Menü'),
          cmd('menu', 'Karten-Menü'),
          cmd('ping', 'Reaktionszeit'),
          cmd('time', 'Uhrzeit'),
          cmd('echo <text>', 'wiederholen'),
          cmd('translate <von> <nach>', 'übersetzen'),
          cmd('todo [text]', 'Quest-Log'),
          cmd('todo done|del <nr>', 'abhaken / löschen'),
          cmd('todo clear', 'alles leeren'),
        ]),
        '',
        ...box('🎵 *MEDIEN*', [
          cmd('play <suche>', 'MP3'),
          cmd('video <suche>', 'MP4'),
          cmd('sticker / ' + p + 's', 'Sticker erstellen'),
          cmd('take [name]', 'Sticker klauen'),
          cmd('vv [me]', 'Einmalansicht'),
          cmd('getpp [@person]', 'Profilbild'),
          cmd('getgpp', 'Gruppenbild'),
          cmd('device', 'Geräte-Info'),
        ]),
        '',
        ...box('🛡️ *GRUPPE*', [
          cmd('groupinfo', 'Infos'),
          cmd('setname <name>', 'Name ändern'),
          cmd('setdesc <text>', 'Beschreibung ändern'),
          cmd('link / ' + p + 'revoke', 'Einladungslink'),
          cmd('lock / ' + p + 'unlock', 'Schreibrechte'),
          cmd('tagall / ' + p + 'hidetag', 'alle taggen'),
          cmd('admins', 'Admins rufen'),
        ]),
        '',
        ...box('👑 *MODERATION*', [
          cmd('kick / ' + p + 'add', 'entfernen / hinzufügen'),
          cmd('promote / ' + p + 'demote', 'Admin geben / nehmen'),
          cmd('mute @person 30m', 'stumm'),
          cmd('unmute @person|all', 'entstummen'),
          cmd('mutelist', 'wer ist stumm'),
          cmd('antilink on|kick|off', 'Links sperren'),
          cmd('del', 'Nachricht löschen'),
          cmd('kiritonuke', 'Gruppe leeren'),
        ]),
        '',
        ...box('🔎 *BAN-CHECK*', [
          cmd('bancheck <nr> ...', 'Status prüfen'),
          cmd('einspruch <nr>', 'Einspruch senden'),
          cmd('einspruchstatus <nr>', 'Stand ansehen'),
        ]),
        '',
        ...box('⚙️ *EINSTELLUNGEN*', [
          cmd('settings', 'Status'),
          cmd('prefix <zeichen>', 'Präfix ändern'),
          'resetprefix » Präfix zurücksetzen',
          cmd('public on|off', 'für alle öffnen'),
          cmd('online on|off', 'immer online'),
          cmd('autoread [groups|private] on|off', 'lesen'),
          cmd('autotyping [groups|private] on|off', 'tippen'),
          cmd('setpname <name>', 'Profilname'),
          cmd('username [name|check|delete]', '@Username'),
        ]),
        '',
        ...box('🤝 *SUDO & SESSIONS*', [
          cmd('sudo add|del|list', 'Verbündete'),
          cmd('sudo lock|unlock <befehl>', 'einschränken'),
          cmd('sudo locks', 'Sperren ansehen'),
          cmd('newsession <nummer>|qr', 'neue Session'),
          cmd('sessions', 'Liste'),
          cmd('delsession <id>', 'löschen'),
          cmd('backup', 'Daten als ZIP'),
          cmd('setpic <karte>', 'Menü-Bild (Hauptowner)'),
        ]),
        '',
        ...box('🎭 *REAKTIONEN*', reactions),
        '',
        '🖤 _Link Start!_',
      ].join('\n')
    },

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

    // !todo <text> | !todo (Liste) | !todo done <nr> | !todo del <nr> | !todo clear
    todo: (args, { msg }) => {
      const file = path.join(dir, 'todos.json')
      let list = []
      if (existsSync(file)) {
        try {
          list = JSON.parse(readFileSync(file, 'utf8'))
        } catch {
          return warn('todos.json ist beschädigt, ich überschreibe sie nicht.')
        }
      }
      const save = () => writeFileSync(file, JSON.stringify(list, null, 2))
      const action = (args[0] || '').toLowerCase()

      if (action === 'clear') {
        list = []
        save()
        return ok('Todo-Liste geleert.')
      }
      if ((action === 'done' || action === 'del') && /^\d+$/.test(args[1] || '') && args.length === 2) {
        const i = Number(args[1]) - 1
        if (!list[i]) return warn('Diese Nummer gibt es nicht.')
        const item = list[i]
        if (action === 'done') item.done = true
        else list.splice(i, 1)
        save()
        return ok(`${action === 'done' ? 'Erledigt' : 'Gelöscht'}: ${item.text}`)
      }

      // Sonst: neuer Eintrag aus dem Text oder der zitierten Nachricht
      const rest = action === 'add' ? args.slice(1) : args
      const text = action === 'list' ? '' : (rest.join(' ') || quotedText(msg)).trim()
      if (text) {
        list.push({ text, done: false })
        save()
        return ok(`Quest #${list.length} notiert: ${text}`)
      }
      return frame('Quest-Log', list.length
        ? list.map((t, i) => `${t.done ? '✅' : '🗡️'} ${i + 1}. ${t.text}`)
        : [`Noch leer. Neu: ${PREFIX}todo <Text>`])
    },

    // !backup — ZIP geht immer nur in den Chat mit dir selbst
    backup: async (args, { sock, msg, jid }) => {
      const me = `${bare(sock.user?.id)}@s.whatsapp.net`
      const all = !!ADMIN_NUMBER && bare(sock.user?.id) === ADMIN_NUMBER
      const tmp = await mkdtemp(path.join(tmpdir(), 'wabot-'))
      try {
        const file = path.join(tmp, 'backup.zip')
        // Admin: ganzer Bot-Ordner. Sonst: nur die eigene Session
        const root = path.resolve(all ? process.cwd() : dir)
        const zip = async (cwd, target) => {
          try {
            await run('zip', ['-r', '-q', file, target, '-x', '*node_modules/*', '*.git/*'], { cwd, timeout: 5 * 60_000 })
          } catch (err) {
            if (err.code === 'ENOENT') throw userError('zip ist nicht installiert (pkg install zip).')
            console.error('backup zip:', err.stderr || err.message)
            throw userError('Backup fehlgeschlagen.')
          }
        }
        await zip(root, '.')
        // Sessions-Ordner außerhalb des Bot-Ordners mitnehmen
        const sessions = path.resolve(SESSIONS_DIR)
        if (all && path.relative(root, sessions).startsWith('..')) await zip(path.dirname(sessions), path.basename(sessions))

        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
        await send(sock, me, {
          document: { url: file },
          mimetype: 'application/zip',
          fileName: `kirito-backup-${stamp}.zip`,
          caption: frame('Backup', [all ? '📦 Alle Bot-Daten' : '📦 Daten dieser Session', '⚠️ *Niemals weiterleiten!* Damit kann man WhatsApp übernehmen.']),
        })
        if (jid !== me) return ok('Backup an deinen eigenen Chat gesendet.')
      } finally {
        await rm(tmp, { recursive: true, force: true })
      }
    },

    // !prefix <zeichen> — gilt nur für diese Session
    prefix: (args) => {
      const next = args[0]
      if (!next) return warn(`Aktuelles Präfix: *${PREFIX}*\nÄndern: ${PREFIX}prefix <Zeichen, Buchstabe oder Emoji>`)
      if ([...next].length > 10) return warn('Maximal 10 Zeichen, ohne Leerzeichen.')
      PREFIX = next
      settings.prefix = next
      saveSettings()
      return frame('Neues Präfix', [`⚔️ Diese Session hört jetzt auf *${next}*`, `Beispiel: ${next}help`, '_Zurücksetzen: einfach resetprefix schreiben._'])
    },

    echo: (args) => (args.length ? args.join(' ') : warn('Nichts zum Wiederholen.')),

    play: async (args, { sock, msg, jid }) => {
      const q = args.join(' ').trim()
      if (!q) return warn(`Nutzung: ${PREFIX}play <Suchbegriff oder YouTube-Link>`)
      await send(sock, jid, { text: '🎵 Suche läuft ... _Link Start!_' }, { quoted: msg })
      await ytFetch(q, 'audio', async ({ title, file, size }) => {
        const media = { mimetype: 'audio/mpeg', fileName: `${title}.mp3` }
        const content = size > 60 * 1024 * 1024
          ? { document: { url: file }, ...media }
          : { audio: { url: file }, ...media }
        await send(sock, jid, content, { quoted: msg })
        await send(sock, jid, { text: frame('Jetzt läuft', [`🎵 ${title}`]) })
      })
    },

    video: async (args, { sock, msg, jid }) => {
      const q = args.join(' ').trim()
      if (!q) return warn(`Nutzung: ${PREFIX}video <Suchbegriff oder YouTube-Link>`)
      await send(sock, jid, { text: '🎬 Suche läuft ... _Link Start!_' }, { quoted: msg })
      await ytFetch(q, 'video', async ({ title, file, size }) => {
        const caption = frame('Video', [`🎬 ${title}`])
        const content = size > 60 * 1024 * 1024
          ? { document: { url: file }, mimetype: 'video/mp4', fileName: `${title}.mp4`, caption }
          : { video: { url: file }, mimetype: 'video/mp4', caption }
        await send(sock, jid, content, { quoted: msg })
      })
    },

    // !sticker [Paketname] — Bild/Video/Gif senden oder darauf antworten
    sticker: async (args, { sock, msg, jid }) => {
      const own = normalizeMessageContent(msg.message)
      const quoted = normalizeMessageContent(ctxInfo(msg)?.quotedMessage)
      const src = own?.imageMessage || own?.videoMessage ? own : quoted
      const type = ['imageMessage', 'videoMessage'].find((t) => src?.[t])
      if (!type) {
        // Antwort auf Nachricht: deren Text, args = Paketname. Sonst: args = Text
        const fromQuote = quotedText(msg)
        const text = (fromQuote || args.join(' ')).trim()
        if (!text) return warn(`Antworte mit ${PREFIX}sticker auf Bild, Video oder Nachricht, oder schreibe ${PREFIX}sticker <Text>.`)
        const pack = (fromQuote && args.join(' ')) || 'Kirito-Bot'
        const image = await textToStickerWebp(text.slice(0, 300))
        const sticker = await setStickerInfo(image, pack, msg.pushName || 'Kirito')
        await send(sock, jid, { sticker }, { quoted: msg })
        return
      }
      if (src[type].viewOnce) return warn('Aus Einmalansichten mache ich keine Sticker.')

      const buffer = await downloadMedia(type, src[type])
      const webp = await toStickerWebp(buffer, type === 'videoMessage')
      const sound = type === 'videoMessage' ? await toStickerSound(buffer) : null
      const sticker = await setStickerInfo(webp, args.join(' ') || 'Kirito-Bot', msg.pushName || 'Kirito')
      await send(sock, jid, { sticker, ...(sound ? { sound } : {}) }, { quoted: msg })
    },
    s: (args, ctx) => commands.sticker(args, ctx),

    // !take [Paketname] — Antwort auf Sticker: unter eigenem Namen neu senden
    take: async (args, { sock, msg, jid }) => {
      const info = ctxInfo(msg)
      const media = normalizeMessageContent(info?.quotedMessage)?.stickerMessage
      if (!media) return warn(`Antworte auf einen Sticker mit ${PREFIX}take [Name]`)
      if (media.isLottie) return warn('Lottie-Sticker kann ich nicht übernehmen.')
      const name = msg.pushName || 'Kirito'
      const sticker = await setStickerInfo(await downloadMedia('stickerMessage', media), args.join(' ') || name, name)
      // Zitate enthalten den Ton nicht, deshalb beim Eintreffen gemerkt
      const audio = media.audioMessage || stickerSounds.get(info.stanzaId)
      const sound = audio ? await downloadMedia('audioMessage', audio) : null
      await send(sock, jid, { sticker, ...(sound ? { sound } : {}) }, { quoted: msg })
    },

    ytmp3: (args, ctx) => commands.play(args, ctx),
    ytmp4: (args, ctx) => commands.video(args, ctx),

    menu: async (args, { sock, msg, jid }) => {
      // Bild über dem Karussell (!setpic menu); ein Fehler hier blockiert das Menü nicht
      const top = path.join('kirito', 'top.jpg')
      if (existsSync(top)) {
        try {
          await send(sock, jid, { image: readFileSync(top) }, { quoted: msg })
        } catch (err) {
          console.error(`[${id}] Menü-Bild:`, err.message)
        }
      }
      try {
        await sendMenuCarousel(sock, jid, msg, PREFIX, sentIds)
      } catch (err) {
        console.error(`[${id}] Menü-Karussell:`, err.message)
        return commands.help()
      }
    },

    // !translate jp de (auf Nachricht antworten) | !translate de (Quelle automatisch) | !translate en de Text
    translate: async (args, { msg }) => {
      const langs = []
      let i = 0
      while (i < args.length && langs.length < 2 && isLang(args[i])) langs.push(normLang(args[i++]))

      if (!langs.length) {
        return warn(
          `Nutzung:\nAntworte auf eine Nachricht mit\n${PREFIX}translate jp de — von Japanisch nach Deutsch\n${PREFIX}translate de — Sprache automatisch erkennen\n\nOder direkt: ${PREFIX}translate en de Hello world`
        )
      }
      const [from, to] = langs.length === 2 ? langs : ['auto', langs[0]]
      if (to === 'auto') return warn('Die Zielsprache darf nicht "auto" sein.')

      const text = (args.slice(i).join(' ') || quotedText(msg)).trim()
      if (!text) {
        return warn('Antworte auf die Nachricht, die übersetzt werden soll, oder schreibe den Text hinter die Sprachen.')
      }

      const r = await translateText(text.slice(0, 3000), from, to)
      const head = from === 'auto' ? `Erkannt: ${r.from}` : from
      return frame('Übersetzer', [`🌐 ${head} → ${to}`, '', r.text])
    },
    tr: (args, ctx) => commands.translate(args, ctx),

    // !device (Antwort auf eine Nachricht) — ohne Antwort: Infos zu deiner eigenen Nachricht
    device: async (args, { sock, msg, jid }) => {
      const info = ctxInfo(msg)
      const quoted = !!info?.stanzaId
      const isGroup = jid.endsWith('@g.us')
      const msgId = quoted ? info.stanzaId : msg.key.id

      // Absender bestimmen
      let who
      if (quoted) who = info.participant || jid
      else if (msg.key.fromMe) who = sock.user?.id
      else who = isGroup ? msg.key.participant : jid

      // Telefonnummer-JID (bei LIDs über Alt-Feld oder Mapping)
      let pnJid = who
      if (who?.endsWith('@lid')) {
        const alt = quoted ? null : isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt
        pnJid = alt || (await resolvePn(sock, who))
      }
      const number = pnJid && pnJid.endsWith('@s.whatsapp.net') ? bare(pnJid) : ''

      // Business oder normales WhatsApp (nur ermittelbar, wenn der Server ein Business-Profil kennt)
      let version = '❓ unbekannt'
      try {
        const profile = await Promise.race([
          sock.getBusinessProfile(pnJid || who),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
        ])
        version = profile ? '💼 WhatsApp Business' : '💬 WhatsApp (normal)'
      } catch {}

      const slot = who?.match(/:(\d+)@/)?.[1]
      const country = number ? countryOf(number) : null
      const carrier = number ? await lookupCarrier(number) : null

      return frame('Geräte-Info', [
        `📱 Gerät: *${detectPlatform(msgId, slot)}*`,
        `📲 Version: *${version}*`,
        ...(slot !== undefined ? [`🔗 Slot: *${slot === '0' ? 'Hauptgerät (Handy)' : `verknüpftes Gerät #${slot}`}*`] : []),
        `📞 Nummer: *${number ? `+${number}` : 'nicht auflösbar (LID)'}*`,
        `🌍 Land: *${country || 'unbekannt'}*`,
        `📡 Anbieter: *${carrier?.name || 'unbekannt'}*`,
        ...(carrier?.type ? [`📶 Typ: *${carrier.type}*`] : []),
        ...(!quoted && msg.pushName ? [`👤 Name: *${msg.pushName}*`] : []),
        '🆔 Msg-ID:',
        '```' + msgId + '```',
      ])
    },

    // !vv (Antwort auf eine Einmalansicht) — schickt das Medium als normale Nachricht
    // !vv me — schickt es stattdessen an deine eigene Nummer (Chat mit dir selbst)
    vv: async (args, { sock, msg, jid }) => {
      const info = ctxInfo(msg)
      if (!info?.stanzaId) return warn(`Antworte auf eine Einmalansicht-Nachricht mit ${PREFIX}vv`)

      let item = voCache.has(info.stanzaId) ? await voCache.get(info.stanzaId) : null

      if (!item) {
        const vo = viewOnceOf(info.quotedMessage)
        if (vo?.type === 'text') {
          item = { type: 'text', text: vo.media.text }
        } else if (vo) {
          try {
            const buffer = await downloadMedia(vo.type, vo.media)
            item = { type: vo.type, buffer, caption: vo.media.caption || '', mimetype: vo.media.mimetype, ptt: !!vo.media.ptt }
          } catch (err) {
            console.error(`[${id}] vv Download:`, err.message, '| Felder:', Object.keys(vo.media).join(','))
          }
        }
      }

      if (!item) {
        return warn(
          'Diese Einmalansicht habe ich nicht. Der Bot kann sie nur speichern, wenn er schon lief, als sie ankam. Bei neuen Einmalansichten klappt es.'
        )
      }

      const toMe = (args[0] || '').toLowerCase() === 'me'
      const target = toMe ? `${bare(sock.user?.id)}@s.whatsapp.net` : jid
      const { type, buffer, caption } = item
      const content =
        type === 'text'
          ? { text: frame('Einmal-Text', [item.text]) }
          : type === 'imageMessage'
          ? { image: buffer, caption }
          : type === 'videoMessage'
            ? { video: buffer, caption, mimetype: item.mimetype || 'video/mp4' }
            : { audio: buffer, mimetype: item.mimetype || 'audio/ogg; codecs=opus', ptt: item.ptt }

      await send(sock, target, content, toMe ? undefined : { quoted: msg })
      if (toMe) return ok('Einmalansicht an deine Nummer gesendet.')
    },

    // !getpp @person | Antwort auf Nachricht | Nummer | ohne Ziel: du selbst bzw. der Privatchat-Partner
    getpp: async (args, { sock, msg, jid }) => {
      const isGroup = jid.endsWith('@g.us')
      const target =
        getTargets(msg, args)[0] ||
        (isGroup ? (msg.key.fromMe ? sock.user?.id : msg.key.participant) : jid)
      if (!target) return NO_TARGET

      let url = null
      try {
        url = await sock.profilePictureUrl(target, 'image')
      } catch {
        // LID: nochmal mit der Telefonnummer versuchen
        const pn = await resolvePn(sock, target)
        if (pn && pn !== target) {
          try {
            url = await sock.profilePictureUrl(pn, 'image')
          } catch {}
        }
      }
      if (!url) return warn('Kein Profilbild gefunden (keins gesetzt oder durch Datenschutz versteckt).')

      await send(
        sock,
        jid,
        { image: { url }, caption: frame('Profilbild', [`👤 @${bare(target)}`]), mentions: [target] },
        { quoted: msg }
      )
    },

    // !newsession qr | !newsession <nummer>  (nur Besitzer)
    newsession: async (args, { sock, msg, jid }) => {
      const useAndroid = (args[0] || '').toLowerCase() === 'android'
      if (useAndroid) args = args.slice(1)
      if (useAndroid && typeof Browsers.android !== 'function') {
        return warn('Deine Baileys-Version kennt den Android-Modus nicht. Aktualisiere sie mit: npm i @whiskeysockets/baileys@latest')
      }
      const mode = (args[0] || '').toLowerCase()
      const byQr = mode === 'qr'
      const digits = String(args[0] || '').replace(/\D/g, '')
      if (!byQr && (digits.length < 8 || digits.length > 15)) {
        return warn(
          `Nutzung:\n${PREFIX}newsession qr — Anmeldung per QR-Code\n${PREFIX}newsession 491701234567 — Anmeldung per Kopplungscode\n${PREFIX}newsession android qr|<nummer> — als Android-Gerät anmelden (Einmalansichten kommen an, nicht für WhatsApp Business)`
        )
      }

      const newId = byQr ? `qr-${Date.now().toString(36)}` : `s-${digits}`
      const newDir = path.join(SESSIONS_DIR, newId)
      pruneLive()
      if (isPaired(newDir)) return warn(`Für diese Nummer gibt es schon eine Session (${newId}).`)
      liveSessions.get(newId)?.stop()
      liveSessions.delete(newId)
      registry?.drop(newId)
      await rm(newDir, { recursive: true, force: true })

      let lastQr = null
      const cleanup = async () => {
        liveSessions.delete(newId)
        registry?.drop(newId)
        await rm(newDir, { recursive: true, force: true }).catch(() => {})
      }

      const child = createSession({
        id: newId,
        dir: newDir,
        phone: byQr ? undefined : digits,
        registry,
        android: useAndroid,
        onEvent: async (type, data) => {
          try {
            if (type === 'qr') {
              const QRCode = (await import('qrcode')).default
              const png = await QRCode.toBuffer(data.qr, { scale: 8, margin: 2 })
              if (lastQr) await deleteQuietly(sock, jid, lastQr)
              const sent = await send(sock, jid, {
                image: png,
                caption: frame('Neue Session', [
                  '📷 WhatsApp → Verknüpfte Geräte → Gerät hinzufügen',
                  '_Der QR-Code wird automatisch erneuert, bis du ihn scannst._',
                ]),
              })
              lastQr = sent?.key || null
            } else if (type === 'pairing') {
              await send(sock, jid, {
                text: frame('Kopplungscode', [
                  `🔑 *${data.code}*`,
                  `📞 +${digits}`,
                  '',
                  'WhatsApp → Verknüpfte Geräte → Gerät hinzufügen → "Stattdessen mit Telefonnummer verknüpfen"',
                  '_Der Code gilt 3 Minuten._',
                ]),
              })
            } else if (type === 'open') {
              if (lastQr) await deleteQuietly(sock, jid, lastQr)
              // Im Manager eintragen, damit die Session nach einem Neustart wieder startet
              registry?.add({ id: newId, phone: data.number || digits, parent: id, android: useAndroid }, child)
              await send(sock, jid, { text: frame('Link Start!', [`✅ Session *${newId}* verbunden als +${data.number}`]) })
            } else if (type === 'pair-failed') {
              await cleanup()
              await send(sock, jid, { text: warn(`Kopplung für ${newId} nicht abgeschlossen. Starte sie neu mit ${PREFIX}newsession.`) })
            } else if (type === 'logout') {
              await cleanup()
              await send(sock, jid, { text: warn(`Session ${newId} wurde in WhatsApp abgemeldet und entfernt.`) })
            }
          } catch (err) {
            console.error(`[${newId}] onEvent ${type}:`, err.message)
            if (err.code === 'ERR_MODULE_NOT_FOUND') {
              child.stop()
              await cleanup()
              await send(sock, jid, { text: warn('Für QR-Codes fehlt das Paket "qrcode". Installiere es mit: npm i qrcode') }).catch(() => {})
            }
          }
        },
      })

      liveSessions.set(newId, child)
      child.start().catch(async (err) => {
        console.error(`[${newId}] Start fehlgeschlagen:`, err)
        child.stop()
        await cleanup()
        await send(sock, jid, { text: warn(`Session ${newId} konnte nicht gestartet werden.`) }).catch(() => {})
      })

      return frame('Neue Session', [
        `🆔 ${newId}`,
        byQr ? '📷 Der QR-Code kommt gleich.' : `🔑 Der Kopplungscode für +${digits} kommt gleich.`,
      ])
    },
    addsession: (args, ctx) => commands.newsession(args, ctx),

    // Zeigt die Sessions, die von DIESER Session aus per !newsession erstellt wurden
    sessions: () => {
      pruneLive()
      const rows = registry
        ? registry.list(id).map((m) => `🗡️ ${m.id} — ${m.status}${m.phone ? ` — +${m.phone}` : ''}`)
        : [...liveSessions.values()].map((x) => `🗡️ ${x.id} — ${x.status}${x.number ? ` — +${x.number}` : ''}`)
      return frame('Sessions', rows.length ? rows : ['Keine per Befehl erstellten Sessions.'])
    },

    delsession: async (args) => {
      const sid = args[0]
      if (!sid) return warn(`Nutzung: ${PREFIX}delsession <id>\n${PREFIX}sessions zeigt die Liste.`)

      const leftover = path.join(SESSIONS_DIR, sid)
      if (/^(s-\d+|qr-[a-z0-9]+)$/.test(sid) && existsSync(leftover) && !isPaired(leftover)) {
        liveSessions.get(sid)?.stop()
        liveSessions.delete(sid)
        registry?.drop(sid)
        await rm(leftover, { recursive: true, force: true })
        return ok(`Reste von ${sid} gelöscht.`)
      }

      if (registry) {
        if (!registry.list(id).some((m) => m.id === sid)) return warn(`Unbekannte Session. ${PREFIX}sessions zeigt die Liste.`)
        await registry.remove(sid)
        liveSessions.delete(sid)
        return ok(`Session ${sid} abgemeldet und gelöscht.`)
      }

      const x = liveSessions.get(sid)
      if (!x) return warn(`Unbekannte Session. ${PREFIX}sessions zeigt die Liste.`)
      await x.logout()
      liveSessions.delete(sid)
      await rm(path.join(SESSIONS_DIR, sid), { recursive: true, force: true })
      return ok(`Session ${sid} abgemeldet und gelöscht.`)
    },

    // !setpic <nr|name> (Bild senden oder darauf antworten) | reset <nr|name> — global, nur Hauptowner
    setpic: async (args, { sock, msg, mainOwner }) => {
      if (!mainOwner) return '🔒 Das darf nur der Hauptowner.'

      // Reihenfolge wie CARDS in menu-carousel.js
      const names = ['allgemein', 'medien', 'sticker', 'gruppe', 'moderation', 'bancheck', 'einstellungen', 'sudo', 'reaktionen']
      const reset = (args[0] || '').toLowerCase() === 'reset'
      const wanted = (args[reset ? 1 : 0] || '').toLowerCase()
      const nr = /^\d+$/.test(wanted) ? Number(wanted) : names.indexOf(wanted) + 1

      const top = wanted === 'menu'
      if (!top && !names[nr - 1]) {
        return frame('Karten-Bilder', [
          'menu — Bild über dem Karussell',
          ...names.map((n, i) => `${i + 1}. ${n}`),
          '',
          `${PREFIX}setpic <nr|name> — mit Bild`,
          `${PREFIX}setpic reset <nr|name>`,
        ])
      }

      const file = path.join('kirito', top ? 'top.jpg' : `${nr}.jpg`)
      const label = top ? 'Menü oben' : names[nr - 1]
      if (reset) {
        await rm(file, { force: true })
        return ok(`Bild *${label}* zurückgesetzt.`)
      }

      const own = normalizeMessageContent(msg.message)
      const src = own?.imageMessage ? own : normalizeMessageContent(ctxInfo(msg)?.quotedMessage)
      const image = src?.imageMessage
      if (!image || image.viewOnce) return warn(`Sende ein Bild mit ${PREFIX}setpic ${wanted} als Text oder antworte damit auf ein Bild.`)

      const buffer = await downloadMedia('imageMessage', image)
      mkdirSync('kirito', { recursive: true })
      writeFileSync(file, buffer)
      return ok(`Neues Bild für *${label}* gesetzt (global).`)
    },

    // !setpname <neuer Name> — ändert den WhatsApp-Profilnamen dieser Session
    // Normal: max. 25 Zeichen, WhatsApp Business: max. 75 (Business wird automatisch erkannt)
    // !setpname force <name> — Längenprüfung überspringen, WhatsApp entscheidet
    setpname: async (args, { sock }) => {
      const force = (args[0] || '').toLowerCase() === 'force'
      const name = (force ? args.slice(1) : args).join(' ').trim()
      if (!name) return warn(`Nutzung: ${PREFIX}setpname <neuer Name>\nBeispiel: ${PREFIX}setpname Kirito`)

      let isBusiness = false
      try {
        const me = `${bare(sock.user?.id)}@s.whatsapp.net`
        const profile = await Promise.race([
          sock.getBusinessProfile(me),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
        ])
        isBusiness = !!profile
      } catch {}

      const max = isBusiness ? BUSINESS_NAME_MAX : NAME_MAX
      if (!force && name.length > max) {
        return warn(
          `Der Name ist zu lang (${name.length}/${max} Zeichen${isBusiness ? ', Business' : ''}).` +
            (isBusiness ? '' : `\nBei WhatsApp Business ggf. mit ${PREFIX}setpname force <name> versuchen.`)
        )
      }
      await sock.updateProfileName(name)
      return frame('Name geändert', [
        `👤 Neuer WhatsApp-Name: *${name}*`,
        `📲 Konto: *${isBusiness ? 'WhatsApp Business' : 'WhatsApp (normal)'}* · ${name.length}/${max} Zeichen`,
      ])
    },
    setwaname: (args, ctx) => commands.setpname(args, ctx),

    // !username — anzeigen | !username <name> — setzen | !username check <name> | !username delete
    username: async (args, { sock }) => {
      if (typeof sock.setUsername !== 'function') {
        return warn('Deine Baileys-Version kann keine Usernames. Update: npm i @whiskeysockets/baileys@latest')
      }
      const action = (args[0] || '').toLowerCase()
      try {
        if (!action) {
          const { username } = await sock.getUsername()
          return frame('Username', [username ? `👤 @${username}` : 'Noch kein Username gesetzt.', `Ändern: ${PREFIX}username <name>`])
        }
        if (action === 'delete') {
          await sock.removeUsername()
          return ok('Username entfernt.')
        }
        const check = action === 'check'
        const name = String(args[check ? 1 : 0] || '').replace(/^@/, '')
        if (!name) return warn(`Nutzung: ${PREFIX}username check <name>`)
        const { available, suggestions } = await sock.checkUsernameAvailability(name)
        if (!available) {
          const list = (suggestions || []).map((x) => `› ${x}`)
          return frame('Nicht verfügbar', [`❌ @${name}`, ...(list.length ? ['', 'Vorschläge:', ...list] : [])])
        }
        if (check) return ok(`@${name} ist frei.`)
        await sock.setUsername(name)
        return frame('Username geändert', [`👤 @${name}`])
      } catch (err) {
        console.error(`[${id}] username:`, err.message, err.data || '')
        const errors = {
          400: 'Ungültiger Name (3–35 Zeichen: Buchstaben, Zahlen, _ und .).',
          40601: 'Der Username ist vergeben oder nicht erlaubt.',
          40602: 'Du hast den Username zu oft geändert.',
          40603: 'Dein Konto darf den Username gerade nicht ändern.',
        }
        throw userError(errors[err.output?.statusCode] || `Username-Fehler: ${err.message}`)
      }
    },

    sudo: async (args, { sock, msg, role }) => {
      const action = (args[0] || '').toLowerCase()
      const rest = args.slice(1)
      const blocked = new Set(settings.sudoBlocked || [])

      if (action === 'locks') {
        return frame('Sudo-Sperren', blocked.size ? [...blocked].map((n) => `🔒 ${PREFIX}${n}`) : ['Keine Befehle gesperrt.'])
      }

      if (action === 'lock' || action === 'unlock') {
        if (role !== 'owner') return warn('Sperren ändern darf nur der Besitzer.')
        const names = rest.map((n) => n.toLowerCase().replace(PREFIX.toLowerCase(), ''))
        const unknown = names.filter((n) => !Object.hasOwn(commands, n))
        if (!names.length || unknown.length) {
          return warn(`Nutzung: ${PREFIX}sudo ${action} <befehl> [befehl2 ...]${unknown.length ? `\nUnbekannt: ${unknown.join(', ')}` : ''}`)
        }
        for (const n of names.flatMap(aliasesOf)) action === 'lock' ? blocked.add(n) : blocked.delete(n)
        settings.sudoBlocked = [...blocked]
        saveSettings()
        return ok(`Für Sudo ${action === 'lock' ? 'gesperrt' : 'freigegeben'}: ${names.join(', ')}`)
      }

      if (action === 'list') {
        if (!sudoSet.size) return frame('Verbündete', ['Noch niemand freigeschaltet.'])
        return frame('Verbündete', [...sudoSet].map((id) => `🗡️ ${id}`))
      }

      if (action === 'add' || action === 'del') {
        const targets = getTargets(msg, rest).map(bare).filter((x) => !OWNER_IDS.has(x))
        if (!targets.length) return NO_TARGET
        const all = new Set(targets)
        for (const t of targets) {
          const lid = await resolveLid(sock, `${t}@s.whatsapp.net`)
          if (lid) all.add(bare(lid))
        }
        for (const t of all) action === 'add' ? sudoSet.add(t) : sudoSet.delete(t)
        saveSudo()
        return action === 'add'
          ? frame('Neuer Verbündeter', [`🤝 ${targets.length} Nutzer freigeschaltet (Vollzugriff).`])
          : frame('Bündnis beendet', [`🗑️ ${targets.length} Nutzer entfernt.`])
      }

      return warn(`Nutzung: ${PREFIX}sudo add|del|list [@person / Antwort / Nummer]\n${PREFIX}sudo lock|unlock <befehl>\n${PREFIX}sudo locks`)
    },

    bancheck: async (args, { sock, msg, jid }) => {
      // Mehrere Nummern: Bulk-Modus
      if (args.length > 1) {
        const numbers = [...new Set(args.map(toApiNumber).filter(Boolean))].slice(0, 20)
        if (!numbers.length) return warn(`Nutzung: ${PREFIX}bancheck <nummer> [nummer2 ...]`)
        const body = await bancheckApi('POST', '/api/v2/bulk-check', { numbers }, 60_000)
        const results = body.results || []
        return frame(`Ban-Check (${results.length})`, results.map((r) => `${r.number} — ${describeBan(r)}`))
      }

      const input = (args[0] || '').trim()
      const digits = input.replace(/[\s()+.-]/g, '')
      if (!input || !/^\+?[\d\s().-]+$/.test(input) || !/^\d{8,15}$/.test(digits)) {
        return warn(`Ungültige Eingabe. Gib genau eine Nummer mit 8–15 Ziffern an.\nBeispiel: ${PREFIX}bancheck 491701234567`)
      }
      const number = `+${digits}`

      await send(sock, jid, { text: `🔎 _Prüfe ${number} ..._` }, { quoted: msg })
      const { banned, inReview, result, appeal } = await checkPhoneStatus(number)

      if (inReview) {
        const t = fmtBerlin(appeal?.appeal_creation_time) || 'Zeitpunkt nicht verfügbar'
        return frame('Ban-Check', [`📞 ${number}`, '🟣 Status: *Einspruch in Prüfung*', `🕒 Eingereicht: ${t}`])
      }
      if (!banned) {
        return frame('Ban-Check', [`📞 ${number}`, '✅ Status: *nicht gesperrt*'])
      }

      const banType = String(appeal?.ban_type || result.ban_type || '').trim().toLowerCase().replace(/[\s-]+/g, '_')
      const isPerma = appeal?.is_perma ?? result.is_perma
      const kind =
        isPerma === true || ['perma_ban', 'permanent_ban'].includes(banType)
          ? '⛔ permanente Sperre'
          : isPerma === false || ['temp_ban', 'temporary_ban', 'soft_ban'].includes(banType)
            ? '⏳ zeitlich begrenzte Sperre'
            : '❔ Sperrdauer unbekannt'

      const created = appeal?.appeal_creation_time || result.appeal_creation_time
      const appealState = created
        ? `Eingereicht: ${fmtBerlin(created)}`
        : result.in_app_ban_appeal === true || result.in_app_ban_appeal === 1
          ? 'möglich'
          : 'nicht möglich'
      const since = fmtBerlin(appeal?.ban_time || result.ban_time) || 'nicht angegeben'
      const reason =
        appeal?.reason || appeal?.reason_url || result.reason || result.violation_label || result.violation_reason || 'nicht angegeben'

      return frame('Ban-Check', [
        `📞 ${number}`,
        '🚫 Status: *gesperrt*',
        `Art: *${kind}*`,
        `📨 Einspruch: ${appealState}`,
        `🕒 Seit: ${since}`,
        `📜 Grund: ${reason}`,
        ...(banType ? [`🏷️ Ban-Typ: ${banType}`] : []),
      ])
    },
    checkban: (args, ctx) => commands.bancheck(args, ctx),

    einspruch: async (args, { sock, msg, jid }) => {
      const number = toApiNumber(args[0])
      if (!number) {
        return warn(`Nutzung: ${PREFIX}einspruch <nummer>\nBeispiel: ${PREFIX}einspruch 491701234567`)
      }
      const last = appealCooldown.get(number) || 0
      const wait = last + APPEAL_COOLDOWN_MS - Date.now()
      if (wait > 0) return warn(`Für ${number} wurde gerade erst ein Einspruch gesendet. Warte noch ${Math.ceil(wait / 60_000)} Min.`)

      await send(sock, jid, { text: `⚔️ _[System] Sende Anfrage für ${number} ..._` }, { quoted: msg })
      const text = APPEAL_TEXT.replace('{NUMBER}', number)
      const r = await bancheckApi('POST', '/api/v2/appeal-submit', {
        phone: number,
        number,
        text,
        appeal_text: text,
        [APPEAL_FIELD]: text,
      })
      appealCooldown.set(number, Date.now())
      return frame('Einspruch eingereicht', [`📞 ${number}`, '', ...describeAppeal(r)])
    },
    appeal: (args, ctx) => commands.einspruch(args, ctx),

    einspruchstatus: async (args) => {
      const number = toApiNumber(args[0])
      if (!number) {
        return warn(`Nutzung: ${PREFIX}einspruchstatus <nummer>\nBeispiel: ${PREFIX}einspruchstatus 491701234567`)
      }
      const r = await bancheckApi('GET', '/api/v2/appeal-status', { phone: number })
      return frame('Einspruchsstatus', [`📞 ${number}`, '', ...describeAppeal(r)])
    },
    appealstatus: (args, ctx) => commands.einspruchstatus(args, ctx),

    ...reactionCommands,

    autoread: scopedToggle('autoread', 'Autoread'),
    autotyping: scopedToggle('autotyping', 'Autotyping'),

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

    public: (args) => {
      const s = parseState((args[0] || '').toLowerCase())
      if (s === null) return warn(`Nutzung: ${PREFIX}public on|off`)
      settings.public = s
      saveSettings()
      return s
        ? frame('Tore geöffnet', ['🌍 Jeder darf jetzt die freigegebenen Skills nutzen.'])
        : frame('Tore geschlossen', ['🔒 Nur Besitzer und Sudo.'])
    },

    settings: () => {
      const yn = (v) => (v ? '✅' : '❌')
      const line = (name, f) => `${name}: Gruppen ${yn(f.groups)} · Privat ${yn(f.private)} · Einzelchats *${f.chats.length}*`
      return frame('Status', [
        `👑 Hauptowner: +${MAIN_OWNER}`,
        `🌍 Öffentlich: ${yn(settings.public)}`,
        `🟢 Immer online: ${yn(settings.online)}`,
        line('👁️ Autoread', settings.autoread),
        line('⌨️ Autotyping', settings.autotyping),
        `🛡️ Antilink aktiv in *${Object.keys(settings.antilink).length}* Gruppen`,
        `🗡️ Sudo-Nutzer: *${sudoSet.size}*`,
      ])
    },

    ...groupCommands,
  }

  // ---------- Berechtigung: 'owner', 'sudo', 'public' oder null ----------
  function getRole(msg) {
    const key = msg.key
    const chat = key.remoteJid
    if (!chat || chat === 'status@broadcast') return null

    const isGroup = chat.endsWith('@g.us')
    const ids = (
      isGroup
        ? [key.participant, key.participantAlt]
        : [chat, key.remoteJidAlt, key.participant, key.participantAlt]
    )
      .filter(Boolean)
      .map(bare)

    if (key.fromMe) return 'owner'
    if (ids.some((x) => OWNER_IDS.has(x))) return 'owner'
    // Hauptowner: Owner-Rechte per Privatchat (in Gruppen nicht, sonst antworten alle Sessions)
    if (!isGroup && isMainOwner(msg)) return 'owner'
    if (ids.some((x) => sudoSet.has(x))) return 'sudo'
    if (settings.public) return 'public'
    return null
  }

  const hasPrefix = (text) => text.toLowerCase().startsWith(PREFIX.toLowerCase())

  // true = Absender ist der Hauptowner (für globale Befehle wie !setpic, auch in Gruppen)
  function isMainOwner(msg) {
    const key = msg.key
    const chat = key.remoteJid
    if (!chat) return false
    const isGroup = chat.endsWith('@g.us')
    const ids = (isGroup ? [key.participant, key.participantAlt] : [chat, key.remoteJidAlt, key.participant, key.participantAlt])
      .filter(Boolean)
      .map(bare)
    if (key.fromMe && bare(sock?.user?.id) === MAIN_OWNER) return true
    return ids.includes(MAIN_OWNER)
  }

  // ---------- Antilink: true = Nachricht wurde behandelt ----------
  async function antilinkCheck(s, msg) {
    const jid = msg.key.remoteJid
    if (!jid?.endsWith('@g.us') || msg.key.fromMe) return false
    const mode = settings.antilink[jid]
    if (!mode) return false

    const text = getText(msg)
    if (!LINK_RE.test(text)) return false
    // Nur echte öffentliche Befehle sind ausgenommen, nicht jeder Text mit dem Präfix
    const t = text.trim()
    if (settings.public && hasPrefix(t) && PUBLIC_ALLOWED.has(t.slice(PREFIX.length).trim().split(/\s+/)[0].toLowerCase())) return false

    const role = getRole(msg)
    if (role === 'owner' || role === 'sudo') return false

    const senderIds = [msg.key.participant, msg.key.participantAlt].filter(Boolean).map(bare)

    try {
      const meta = await s.groupMetadata(jid)
      const isAdmin = meta.participants.some(
        (p) =>
          p.admin &&
          [p.id, p.lid, p.phoneNumber].filter(Boolean).map(bare).some((x) => senderIds.includes(x))
      )
      if (isAdmin) return false
    } catch (err) {
      console.error(`[${id}] antilink groupMetadata:`, err.message)
      return false
    }

    try {
      await s.sendMessage(jid, { delete: msg.key })
      if (mode === 'kick' && msg.key.participant) {
        await s.groupParticipantsUpdate(jid, [msg.key.participant], 'remove')
        await send(s, jid, {
          text: frame('Antilink', [`🚪 @${bare(msg.key.participant)} wurde wegen eines Links entfernt.`]),
          mentions: [msg.key.participant],
        })
      } else {
        await send(s, jid, {
          text: warn(`@${bare(msg.key.participant)} hier sind keine Links erlaubt.`),
          mentions: msg.key.participant ? [msg.key.participant] : [],
        })
      }
    } catch (err) {
      console.error(`[${id}] antilink (Bot braucht Admin-Rechte):`, err.message)
    }
    return true
  }

  // ---------- Verbindung ----------
  const clearTimers = () => {
    clearInterval(onlineTimer)
    clearTimeout(reconnectTimer)
    clearTimeout(pairTimer)
  }

  function stop() {
    stopped = true
    status = 'stopped'
    clearTimers()
    try {
      sock?.end(undefined)
    } catch {}
  }

  // Meldet das Gerät in WhatsApp ab und stoppt die Session
  async function logout() {
    stopped = true
    status = 'stopped'
    clearTimers()
    try {
      await sock?.logout()
    } catch {}
    try {
      sock?.end(undefined)
    } catch {}
  }

  async function start() {
    if (stopped) return
    const { state, saveCreds } = await useMultiFileAuthState(authDir)
    const { version } = await fetchLatestBaileysVersion()
    if (stopped) return

    addOwner(state.creds.me?.id)
    addOwner(state.creds.me?.lid)

    const s = makeWASocket({
      version,
      auth: state,
      logger,
      browser: (android || state.creds.account) && typeof Browsers.android === 'function' ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: settings.online,
    })
    sock = s

    s.ev.on('creds.update', saveCreds)

    s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      // Kein Kopplungscode gewünscht (keine Nummer): QR-Code weiterreichen
      if (qr && !state.creds.me && !phone) {
        if (status !== 'pairing') {
          status = 'pairing'
          pairTimer = setTimeout(() => {
            if (!state.creds.me && !stopped) {
              stop()
              onEvent('pair-failed', {})
            }
          }, PAIR_TIMEOUT_MS)
        }
        onEvent('qr', { qr })
      }

      // Noch nicht verknüpft: statt QR-Code einen Kopplungscode anfordern
      if (qr && !state.creds.me && phone && !pairingRequested) {
        pairingRequested = true
        status = 'pairing'
        try {
          const code = await s.requestPairingCode(phone, PAIRING_CODE)
          onEvent('pairing', { code: String(code).match(/.{1,4}/g).join('-') })
          pairTimer = setTimeout(() => {
            if (!state.creds.me && !stopped) {
              stop()
              onEvent('pair-failed', {})
            }
          }, PAIR_TIMEOUT_MS)
        } catch (err) {
          console.error(`[${id}] Kopplungscode:`, err.message)
          stop()
          onEvent('pair-failed', { reason: err.message })
        }
      }

      if (connection === 'open') {
        clearTimeout(pairTimer)
        status = 'open'
        number = bare(s.user?.id)
        addOwner(s.user?.id)
        addOwner(s.user?.lid)
        resolveLid(s, `${number}@s.whatsapp.net`).then(addOwner)
        console.log(`⚔️  [${id}] Link Start! Verbunden als ${number}`)

        clearInterval(onlineTimer)
        if (settings.online) s.sendPresenceUpdate('available').catch(() => {})
        onlineTimer = setInterval(() => {
          if (settings.online) s.sendPresenceUpdate('available').catch(() => {})
        }, 30_000)

        onEvent('open', { number })
      }

      if (connection === 'close') {
        clearInterval(onlineTimer)
        if (stopped) return
        const code = lastDisconnect?.error?.output?.statusCode

        if (code === DisconnectReason.loggedOut) {
          stopped = true
          status = 'stopped'
          clearTimeout(pairTimer)
          onEvent('logout', {})
          return
        }
        if (!state.creds.me) {
          // Kopplung wurde nie abgeschlossen
          stopped = true
          status = 'stopped'
          clearTimeout(pairTimer)
          onEvent('pair-failed', {})
          return
        }

        status = 'reconnecting'
        console.log(`🔄 [${id}] Verbindung getrennt (Code ${code}), verbinde neu ...`)
        reconnectTimer = setTimeout(() => start().catch((e) => console.error(`[${id}]`, e)), 3000)
      }
    })

    s.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return

      for (const msg of messages) {
        try {
          if (!msg.message) {
            if (DEBUG && msg.messageStubType) {
              console.log(`[${id}] Nachricht ohne Inhalt (Stub ${msg.messageStubType}) in ${msg.key.remoteJid} fromMe=${!!msg.key.fromMe} ${JSON.stringify(msg.messageStubParameters || []).slice(0, 150)}`)
            }
            continue
          }
          if (sentIds.has(msg.key.id)) continue

          cacheViewOnce(msg)
          cacheStickerSound(msg)

          const ts = Number(msg.messageTimestamp) || 0
          if (ts && ts < startedAt - 30) continue

          if (DEBUG) {
            console.log(`[${id}] Nachricht:`, type, 'fromMe=' + !!msg.key.fromMe, msg.key.remoteJid, Object.keys(msg.message).join(','))
          }

          // Autoread / Autotyping (nur bei Nachrichten anderer)
          const chatJid = msg.key.remoteJid
          if (!msg.key.fromMe && chatJid && chatJid !== 'status@broadcast') {
            if (featureOn('autoread', chatJid)) s.readMessages([msg.key]).catch(() => {})
            if (featureOn('autotyping', chatJid)) {
              s.sendPresenceUpdate('composing', chatJid).catch(() => {})
              setTimeout(() => s.sendPresenceUpdate('paused', chatJid).catch(() => {}), 3000)
            }
          }

          if (await antilinkCheck(s, msg)) continue
          if (await muteCheck(s, msg)) continue

          const role = getRole(msg)
          if (!role) continue

          const text = getText(msg).trim()
          // "resetprefix" ohne Präfix setzt zurück (nur Besitzer)
          if (role === 'owner' && text.toLowerCase() === 'resetprefix') {
            PREFIX = DEFAULT_PREFIX
            delete settings.prefix
            saveSettings()
            await send(s, msg.key.remoteJid, { text: frame('Präfix zurückgesetzt', [`⚔️ Diese Session hört wieder auf *${PREFIX}*`]) }, { quoted: msg })
            continue
          }

          // !prefix funktioniert immer, falls man sein Präfix vergisst
          const used = hasPrefix(text) ? PREFIX : /^!prefix(\s|$)/i.test(text) ? '!' : null
          if (!used) continue

          const [rawName, ...args] = text.slice(used.length).trim().split(/\s+/)
          const name = rawName.toLowerCase()
          const handler = Object.hasOwn(commands, name) ? commands[name] : undefined
          const jid = msg.key.remoteJid
          const isGroup = jid.endsWith('@g.us')

          if (!handler) {
            if (/^[\p{L}\p{N}]+$/u.test(used)) continue
            await send(s, jid, { text: `❓ Unbekannter Skill. ${PREFIX}help zeigt dein Menü.` }, { quoted: msg })
            continue
          }

          console.log(`⚔️  [${id}] [${role}] ${used}${name}`)

          if (OWNER_ONLY.has(name) && role !== 'owner') {
            await send(s, jid, { text: '🔒 Das darf nur der schwarze Schwertkämpfer (Besitzer).' }, { quoted: msg })
            continue
          }

          if (role === 'sudo' && settings.sudoBlocked?.includes(name)) {
            await send(s, jid, { text: '🔒 Diesen Skill hat der Besitzer für Sudo gesperrt.' }, { quoted: msg })
            continue
          }

          if (role === 'public' && !PUBLIC_ALLOWED.has(name)) {
            await send(s, jid, { text: '🔒 Dieser Skill ist im öffentlichen Modus nicht verfügbar.' }, { quoted: msg })
            continue
          }

          if (GROUP_ONLY.has(name) && !isGroup) {
            await send(s, jid, { text: '🏰 Dieser Skill funktioniert nur in Gruppen.' }, { quoted: msg })
            continue
          }

          const reply = await handler(args, { sock: s, msg, jid, role, mainOwner: isMainOwner(msg) })
          if (reply) await send(s, jid, { text: reply }, { quoted: msg })
        } catch (err) {
          console.error(`[${id}] Fehler bei Nachricht:`, err)
          try {
            await send(
              s,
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

  return {
    id,
    phone,
    start,
    stop,
    logout,
    get status() {
      return status
    },
    get number() {
      return number
    },
  }
}
