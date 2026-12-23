import { generateWAMessageFromContent, prepareWAMessageMedia, normalizeMessageContent } from '@whiskeysockets/baileys'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const run = promisify(execFile)

// Karten: [Titel, Text, Buttons [Beschriftung, Befehl ohne Präfix]] — max. 10 Karten, 3 Buttons
const CARDS = (p) => [
  ['🗡️ Allgemein', `${p}ping · ${p}time · ${p}echo <text>`, [['⏱️ Ping', 'ping'], ['🕒 Uhrzeit', 'time'], ['📜 Alle Befehle', 'help']]],
  ['🎵 Medien', `${p}play <suche>\n${p}video <suche>\n${p}translate <von> <nach>`, [['🎵 Play', 'play'], ['🎬 Video', 'video'], ['🌐 Übersetzen', 'translate']]],
  ['🎭 Reaktionen', `Als Antwort auf eine Nachricht:\n${p}hug ${p}slap ${p}pat ${p}kiss ...`, [['🤗 Hug', 'hug'], ['🤚 Pat', 'pat'], ['💃 Dance', 'dance']]],
  ['🛡️ Gruppe', `${p}tagall · ${p}mute · ${p}antilink`, [['ℹ️ Gruppeninfo', 'groupinfo'], ['👑 Admins', 'admins'], ['🔇 Stumm-Liste', 'mutelist']]],
  ['⚙️ Einstellungen', 'Nur Besitzer & Sudo', [['📊 Status', 'settings'], ['🤝 Sudo-Liste', 'sudo list'], ['🗂️ Sessions', 'sessions']]],
]

// Eigenes Bild: menu.jpg in den Bot-Ordner legen. Sonst wird ein dunkles Bild erzeugt.
async function headerImage() {
  if (existsSync('menu.jpg')) return readFile('menu.jpg')
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-menu-'))
  try {
    const file = path.join(dir, 'menu.jpg')
    await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x111827:s=800x450', '-frames:v', '1', file], { timeout: 20_000 })
    return await readFile(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function sendMenuCarousel(sock, jid, quoted, prefix, sentIds) {
  const { imageMessage } = await prepareWAMessageMedia({ image: await headerImage() }, { upload: sock.waUploadToServer })

  const cards = CARDS(prefix).map(([title, text, buttons]) => ({
    header: { title, hasMediaAttachment: true, imageMessage },
    body: { text },
    footer: { text: '🖤 Kirito-Bot' },
    nativeFlowMessage: {
      buttons: buttons.map(([label, cmd]) => ({
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({ display_text: label, id: prefix + cmd }),
      })),
    },
  }))

  const msg = generateWAMessageFromContent(
    jid,
    {
      interactiveMessage: {
        body: { text: '⚔️ *KIRITO-BOT* ⚔️\nWische durch das Menü ➡️' },
        carouselMessage: { cards, messageVersion: 1 },
      },
    },
    { userJid: sock.user.id, quoted }
  )

  sentIds.add(msg.key.id)
  await sock.relayMessage(jid, msg.message, {
    messageId: msg.key.id,
    additionalNodes: [
      {
        tag: 'biz',
        attrs: {},
        content: [
          {
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
          },
        ],
      },
    ],
  })
}

// Liefert die Button-ID (z. B. "!ping"), wenn jemand auf einen Button getippt hat
export function buttonId(message) {
  const m = normalizeMessageContent(message)
  const json = m?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson
  if (json) {
    try {
      return JSON.parse(json).id || ''
    } catch {}
  }
  return m?.templateButtonReplyMessage?.selectedId || m?.buttonsResponseMessage?.selectedButtonId || ''
}
