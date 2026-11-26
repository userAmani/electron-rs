import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const article = 'https://web.shuiwujia.com/pc/detail?id=fixture&type=article#section'
const external = 'https://web.shuiwujia.com.example.test/pc/detail?id=fixture'
const tasks = 'https://ai.shuiwujia.com/tasks?tab=mine#active'
const websiteLookalike = 'https://ai.shuiwujia.com.example.test/tasks'
const platformPath = '/api/waterbuddy/portal/token'
const websitePath = '/api/waterbuddy/portal/waterplusai-token'

async function run() {
  if (process.versions.electron) return verify()
  const home = mkdtempSync(path.join(tmpdir(), 'waterplus-browser-portal-'))
  const env = { ...process.env, BROWSER_PORTAL_HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const child = spawn(require('electron'), [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    const timeout = setTimeout(() => child.kill(), 20_000)
    try {
      const [code, signal] = await once(child, 'exit')
      assert.equal(code, 0, `Electron preview fixture exited with ${signal ?? code}`)
    } finally { clearTimeout(timeout) }
  } finally { rmSync(home, { recursive: true, force: true }) }
}

async function verify() {
  const { app, session, webContents } = require('electron')
  const { Factory } = require('../../assets/runtime/factory.cjs')
  const { Protocols } = require('../../assets/runtime/protocol.cjs')
  const { Webviews } = require('../../assets/runtime/webview.cjs')
  const { Windows } = require('../../assets/runtime/window.cjs')
  const { Environment } = require('../../assets/runtime/environment.cjs')
  const { Policies } = require('../../assets/runtime/policy.cjs')
  const { Downloads } = require('../../assets/runtime/downloads.cjs')
  const { createCommands } = require('../../assets/runtime/commands.cjs')
  Protocols.registerPrivileged(['tauri'])
  app.setPath('userData', process.env.BROWSER_PORTAL_HOME)
  await app.whenReady()
  let signedIn = true
  const requests = []
  const server = createServer((request, response) => {
    if (request.url === '/launch') { response.writeHead(303, { location: '/', 'set-cookie': 'core=synthetic' }).end(); return }
    if (request.url === platformPath || request.url === websitePath) {
      requests.push({ path: request.url, method: request.method, guard: request.headers['x-waterbuddy-portal'], cookie: request.headers.cookie, fetchSite: request.headers['sec-fetch-site'] })
      const token = request.url === websitePath ? 'fixture-ai-token' : 'fixture-platform-token'
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: signedIn ? token : '' }))
      return
    }
    if (request.url === '/api/waterbuddy/logout') { signedIn = false; response.writeHead(200).end('{}'); return }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Core fixture</title>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const core = `http://127.0.0.1:${server.address().port}`
    const webviews = new Webviews(), windows = new Windows(), popups = new Map()
    const transport = { closed: false, send(event, params) {
      if (event === 'webview.navigationRequested') policies.answerNavigation(params.id, true)
      if (event === 'protocol.request') protocols.answer(params.id, {
        status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<title>Desktop shell</title>').toString('base64'),
      })
    }, request() { return { action: 'deny' } } }
    const policies = new Policies({ transport, downloads: new Downloads(), webviews, windows, popups })
    const protocols = new Protocols({ policies, transport })
    protocols.register('tauri')
    const factory = new Factory({ webviews, windows, popups, policies, protocols, transport, environment: new Environment(webviews) })
    const commands = createCommands({ webviews, windows, protocols, factory, policies })
    const hosted = await commands['webHost.authenticate']({ url: core + '/launch' })
    let nextId = 0
    async function openCore() {
      const windowId = ++nextId
      const webviewId = ++nextId
      factory.createWindow({
        windowId, window: { visible: false },
        webview: { webviewId, url: 'tauri://localhost/', browserHost: true, authenticatedWebHostSession: true, policy: { navigation: true } },
      })
      const { contents } = webviews.get(webviewId)
      await once(contents, 'did-finish-load')
      commands['webHost.bind']({ webviewId, hostId: hosted.id })
      await contents.loadURL(hosted.documentUrl)
      return { webviewId, contents }
    }
    const { webviewId, contents } = await openCore()
    const installedProtocols = new Set()
    async function openPreview(name, url) {
      const reservation = factory.acquireBrowserGuest(webviewId, name)
      const previewSession = session.fromPartition(reservation.partition)
      if (!installedProtocols.has(reservation.partition)) {
        installedProtocols.add(reservation.partition)
        previewSession.protocol.handle('https', request => {
          assert.equal(new URL(request.url).searchParams.has('waterbuddy_token'), false)
          assert.equal(request.url.includes('fixture-ai-token'), false)
          assert.equal(request.headers.has('authorization'), false)
          return new Response(`<script>window.tokensAtStart = {
            platform: sessionStorage.getItem('waterbuddy-portal-token'),
            website: localStorage.getItem('token'),
          }</script>`, { headers: { 'content-type': 'text/html' } })
        })
      }
      const spec = JSON.stringify(reservation)
      const id = await contents.executeJavaScript(`new Promise((resolve, reject) => {
        const spec = ${spec};
        const view = document.createElement('webview');
        view.partition = spec.partition;
        view.src = 'about:blank#' + spec.lease;
        view.addEventListener('dom-ready', () => resolve(view.getWebContentsId()), { once: true });
        view.addEventListener('did-fail-load', event => reject(new Error(event.errorDescription)), { once: true });
        document.body.append(view);
      })`)
      const guest = webContents.fromId(id)
      if (guest.isLoading()) await once(guest, 'did-stop-loading')
      await guest.loadURL(url)
      return guest
    }
    const portalRequest = path => ({ path, method: 'POST', guard: '1', cookie: 'core=synthetic', fetchSite: undefined })
    const tokens = guest => guest.executeJavaScript('window.tokensAtStart')
    const guest = await openPreview('article', article)
    assert.equal(guest.getURL(), article)
    assert.deepEqual(await tokens(guest), { platform: 'fixture-platform-token', website: null })
    const website = await openPreview('tasks', tasks)
    assert.equal(website.getURL(), tasks)
    assert.deepEqual(await tokens(website), { platform: null, website: 'fixture-ai-token' })
    assert.equal(await website.executeJavaScript(`history.pushState({}, '', '/another-page'); localStorage.getItem('token')`), 'fixture-ai-token')
    assert.equal(new URL(website.getURL()).pathname, '/another-page')
    const other = await openPreview('external', external)
    assert.deepEqual(await tokens(other), { platform: null, website: null })
    const lookalike = await openPreview('website-lookalike', websiteLookalike)
    assert.deepEqual(await tokens(lookalike), { platform: null, website: null })
    const rendererStatus = await contents.executeJavaScript(`fetch(${JSON.stringify(websitePath)}, {
      method: 'POST', headers: { 'x-waterbuddy-portal': '1' },
    }).then(response => response.status, () => 0)`)
    assert.ok([0, 403].includes(rendererStatus))
    assert.deepEqual(requests, [portalRequest(platformPath), portalRequest(websitePath)])
    const logoutWindow = await openCore()
    const closed = Promise.all([once(guest, 'destroyed'), once(website, 'destroyed')])
    const logoutStatus = await logoutWindow.contents.executeJavaScript('fetch("/api/waterbuddy/logout", { method: "POST" }).then(response => response.status)')
    assert.equal(logoutStatus, 200)
    await closed
    assert.equal(other.isDestroyed(), false)
    assert.equal(lookalike.isDestroyed(), false)
    const anonymousArticle = await openPreview('anonymous-article', article)
    assert.deepEqual(await tokens(anonymousArticle), { platform: null, website: null })
    const anonymousWebsite = await openPreview('tasks', tasks)
    assert.deepEqual(await tokens(anonymousWebsite), { platform: null, website: null })
    assert.equal(await anonymousWebsite.executeJavaScript('localStorage.getItem("waterplusai-desktop-login")'), null)
    assert.deepEqual(requests, [portalRequest(platformPath), portalRequest(websitePath), portalRequest(platformPath), portalRequest(websitePath)])
    console.log('Water Window and WaterPlusAI preview login, isolation and logout: PASS')
    app.exit(0)
  } catch (error) {
    console.error(error)
    app.exit(1)
  } finally { server.close() }
}

void run().catch(error => { console.error(error); process.exitCode = 1 })
