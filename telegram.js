// Telegram-Steuerung für WhatsApp-Sessions (nur Node 18+, keine zusätzlichen Pakete)

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const STATUS = {
  open: '🟢 online',
  starting: '🟡 startet',
  reconnecting: '🟡 verbindet neu',
  pairing: '🔑 wartet auf Code',
  stopped: '⚫ gestoppt',
}

export function startTelegram({ token, adminId, allowed = [], maxPerUser = 1, maxTotal = 10, manager }) {
  const api = async (method, body) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    if (!json.ok) throw new Error(json.description || `Telegram-Fehler bei ${method}`)
    return json.result
  }

  const send = (chat, text) =>
    api('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }).catch((err) =>
      console.error('Telegram senden:', err.message)
    )

  const sessionLine = (s) =>
    `• <code>${esc(s.id)}</code> — +${esc(s.phone)} — ${STATUS[s.status] || esc(s.status)}`

  async function handle(msg) {
    // Nur Privatchats, damit Kopplungscodes nie in Gruppen landen
    if (msg.chat.type !== 'private' || !msg.text) return

    const uid = String(msg.from.id)
    const chat = msg.chat.id
    const isAdmin = !!adminId && uid === String(adminId)
    const [raw, ...args] = msg.text.trim().split(/\s+/)
    if (!raw.startsWith('/')) return
    const cmd = raw.slice(1).split('@')[0].toLowerCase()
    const reply = (t) => send(chat, t)

    if (allowed.length && !isAdmin && !allowed.includes(uid)) {
      return reply('🔒 Du hast keinen Zugriff auf diesen Bot.')
    }

    if (cmd === 'start' || cmd === 'help') {
      return reply(
        [
          '⚔️ <b>Kirito-Bot Verwaltung</b>',
          '',
          '/connect &lt;nummer&gt; — neue WhatsApp-Session verbinden (z. B. <code>/connect 491701234567</code>)',
          '/sessions — deine Sessions',
          '/delete &lt;id&gt; — Session löschen',
          ...(isAdmin ? ['/all — alle Sessions (Admin)'] : []),
          '',
          `Deine Telegram-ID: <code>${uid}</code>`,
          'Die verknüpfte WhatsApp-Nummer ist automatisch Besitzer der Session.',
        ].join('\n')
      )
    }

    if (cmd === 'connect') {
      const phone = (args[0] || '').replace(/\D/g, '')
      if (phone.length < 7 || phone.length > 15) {
        return reply('Nutzung: <code>/connect 491701234567</code>\n(Ländervorwahl + Nummer, ohne + und ohne führende 0)')
      }
      const all = manager.list()
      if (!isAdmin && all.filter((s) => s.tg === uid).length >= maxPerUser) {
        return reply(`❌ Du hast schon ${maxPerUser} Session(s). Lösche zuerst eine mit /delete.`)
      }
      if (all.length >= maxTotal) return reply('❌ Der Bot ist voll. Versuche es später erneut.')
      try {
        const entry = await manager.add({ phone, tg: uid, chat })
        return reply(`⏳ Session <code>${esc(entry.id)}</code> wird gestartet ... der Kopplungscode kommt gleich.`)
      } catch (err) {
        return reply(`❌ ${esc(err.message)}`)
      }
    }

    if (cmd === 'sessions' || cmd === 'all') {
      const list = manager.list().filter((s) => (cmd === 'all' && isAdmin) || s.tg === uid)
      if (!list.length) return reply('Keine Sessions. Mit /connect legst du eine an.')
      return reply(['<b>Sessions</b>', ...list.map(sessionLine)].join('\n'))
    }

    if (cmd === 'delete') {
      const id = args[0]
      if (!id) return reply('Nutzung: <code>/delete &lt;id&gt;</code> (IDs siehst du mit /sessions)')
      const entry = manager.get(id)
      if (!entry || (entry.tg !== uid && !isAdmin)) return reply('❌ Session nicht gefunden.')
      if ((args[1] || '').toLowerCase() !== 'ja') {
        return reply(
          `⚠️ Session <code>${esc(id)}</code> (+${esc(entry.phone)}) wirklich löschen? Das Gerät wird in WhatsApp abgemeldet.\n\nBestätigen: <code>/delete ${esc(id)} ja</code>`
        )
      }
      await manager.remove(id)
      return reply(`🗑️ Session <code>${esc(id)}</code> gelöscht.`)
    }

    return reply('❓ Unbekannter Befehl. /help zeigt die Befehle.')
  }

  async function poll() {
    let offset = 0
    for (;;) {
      try {
        const updates = await api('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] })
        for (const u of updates) {
          offset = u.update_id + 1
          if (u.message) handle(u.message).catch((err) => console.error('Telegram Fehler:', err))
        }
      } catch (err) {
        console.error('Telegram Polling:', err.message)
        await sleep(5000)
      }
    }
  }

  poll()
  console.log('📨 Telegram-Steuerung läuft.')
  return { send }
}
