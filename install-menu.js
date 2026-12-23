// Baut !menu in session.js ein. Start im Bot-Ordner: node install-menu.mjs
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'

const stop = (t) => { console.error('❌ ' + t); process.exit(1) }
if (!existsSync('session.js')) stop('session.js nicht gefunden. Starte das Skript im Bot-Ordner.')
if (!existsSync('menu-carousel.js')) stop('menu-carousel.js fehlt im Bot-Ordner.')

let code = readFileSync('session.js', 'utf8').replace(/\r\n/g, '\n')
if (code.includes('menu-carousel.js')) stop('Das Menü ist schon (teilweise) eingebaut, nichts geändert.')

const swap = (find, replace) => {
  if (code.split(find).length !== 2) stop(`Stelle nicht eindeutig gefunden: ${find.trim()} (nichts geändert)`)
  code = code.replace(find, () => replace)
}

swap("import path from 'node:path'\n",
  "import path from 'node:path'\nimport { sendMenuCarousel, buttonId } from './menu-carousel.js'\n")
swap('    m.conversation ||\n', '    buttonId(msg.message) ||\n    m.conversation ||\n')
swap('    help: () => {\n',
  '    menu: async (args, { sock, msg, jid }) => {\n      await sendMenuCarousel(sock, jid, msg, PREFIX, sentIds)\n    },\n\n    help: () => {\n')
swap("const PUBLIC_ALLOWED = new Set(['help', ", "const PUBLIC_ALLOWED = new Set(['menu', 'help', ")

copyFileSync('session.js', 'session.backup.js')
writeFileSync('session.js', code)
console.log('✅ !menu eingebaut. Sicherung: session.backup.js. Bitte den Bot neu starten.')
