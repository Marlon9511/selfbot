import { generateWAMessageFromContent, prepareWAMessageMedia, normalizeMessageContent } from '@whiskeysockets/baileys'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const run = promisify(execFile)

// Karten: [Titel, Text, Buttons [Beschriftung, Befehl ohne Präfix]] — max. 10 Karten, 3 Buttons
// Die Reihenfolge bestimmt das Bild: Karte 1 = kirito/1.jpg, Karte 2 = kirito/2.jpg ...
const CARDS = (p) => {
  const list = (...names) => names.map((n) => `› ${p}${n}`).join('\n')
  return [
    ['🗡️ Allgemein', list('help', 'ping', 'time', 'echo <text>', 'translate <von> <nach>'), [['📜 Alle Befehle', 'help'], ['⏱️ Ping', 'ping'], ['🕒 Uhrzeit', 'time']]],
    ['🎵 Medien', list('play <suche>', 'video <suche>', 'getpp @person', 'getgpp', 'device', 'vv'), [['🎵 Play', 'play'], ['🎬 Video', 'video'], ['📱 Gerät', 'device']]],
    ['✨ Sticker & Quests', list('sticker', 'take <name>', 'todo <text>', 'todo done <nr>', 'todo del <nr>'), [['✨ Sticker', 'sticker'], ['🎒 Take', 'take'], ['📝 Quest-Log', 'todo']]],
    ['🛡️ Gruppe', list('setname <name>', 'setdesc <text>', 'link', 'revoke', 'lock', 'unlock', 'tagall', 'hidetag'), [['ℹ️ Gruppeninfo', 'groupinfo'], ['👑 Admins', 'admins'], ['🔗 Link', 'link']]],
    ['👑 Moderation', list('kick', 'add', 'promote', 'demote', 'mute @person 30m', 'unmute', 'antilink', 'del', 'kiritonuke'), [['🔇 Stumm-Liste', 'mutelist'], ['🚫 Antilink', 'antilink']]],
    ['🔎 Ban-Check', list('bancheck <nr>', 'einspruch <nr>', 'einspruchstatus <nr>'), [['🔎 Ban-Check', 'bancheck'], ['📨 Einspruch', 'einspruch']]],
    ['⚙️ Einstellungen', list('prefix <zeichen>', 'public on|off', 'online on|off', 'autoread on|off', 'autotyping on|off', 'setpname <name>', 'username') + '\n› resetprefix', [['📊 Status', 'settings'], ['🔤 Präfix', 'prefix'], ['👤 Username', 'username']]],
    ['🤝 Sudo & Sessions', list('sudo add|del', 'sudo lock|unlock', 'newsession <nr>', 'delsession <id>', 'backup'), [['🤝 Sudo-Liste', 'sudo list'], ['🔒 Sperren', 'sudo locks'], ['🗂️ Sessions', 'sessions']]],
    ['🎭 Reaktionen', `Als Antwort auf eine Nachricht:\n${p}hug ${p}slap ${p}pat ${p}kiss ...\nAlle: ${p}help`, [['🤗 Hug', 'hug'], ['🤚 Pat', 'pat'], ['💃 Dance', 'dance']]],
  ]
}

// Bild je Karte: kirito/<nr>.jpg, sonst menu.jpg, sonst ein dunkles Bild
async function headerImage(nr) {
  for (const file of [path.join('kirito', `${nr}.jpg`), 'menu.jpg']) {
    if (existsSync(file)) return { key: file, data: await readFile(file) }
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'wabot-menu-'))
  try {
    const file = path.join(dir, 'menu.jpg')
    await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x111827:s=800x450', '-frames:v', '1', file], { timeout: 20_000 })
    return { key: 'leer', data: await readFile(file) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function sendMenuCarousel(sock, jid, quoted, prefix, sentIds) {
  const uploads = new Map() // gleiches Bild nur einmal hochladen
  const cards = []
  for (const [i, [title, text, buttons]] of CARDS(prefix).entries()) {
    const { key, data } = await headerImage(i + 1)
    if (!uploads.has(key)) {
      uploads.set(key, (await prepareWAMessageMedia({ image: data }, { upload: sock.waUploadToServer })).imageMessage)
    }
    cards.push({
      header: { title, hasMediaAttachment: true, imageMessage: uploads.get(key) },
      body: { text },
      footer: { text: '🖤 Kirito-Bot' },
      nativeFlowMessage: {
        buttons: buttons.map(([label, cmd]) => ({
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({ display_text: label, id: prefix + cmd }),
        })),
      },
    })
  }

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
