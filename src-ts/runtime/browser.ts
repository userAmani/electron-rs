import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { documentOrigin } from './origin'
import { session } from 'electron'
import type { WebContents } from 'electron'
import type { Webview } from './webview'
import type { Transport } from '../socket/transport'
import type { AuthenticatedHosts } from './authenticated-host'

type PortalDestination = { url: string; portal: 'waterplusai' | 'water-window' }
type PortalHandoff = PortalDestination & { expiresAt: number; token?: string }
type Lease = { owner: Webview; partition: string; frame: WebContents['mainFrame']; attached: boolean; guest?: WebContents; portal?: PortalHandoff; portalSignedIn?: boolean }

function portalDestination(value: string): PortalDestination | undefined {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (url.username || url.password) return
  url.hash = ''
  if (url.origin === 'https://ai.shuiwujia.com') return { url: url.href, portal: 'waterplusai' }
  if (url.origin === 'https://web.shuiwujia.com' && ['/pc/detail', '/pc/detail/'].includes(url.pathname) &&
    !url.searchParams.has('waterbuddy_token') && !url.searchParams.has('waterbuddy_logout')) {
    return { url: url.href, portal: 'water-window' }
  }
}

export class BrowserGuests {
  private readonly partitions = new Map<string, string>()
  private readonly hosts = new Map<Webview, string>()
  private readonly leases = new Map<string, Lease>()

  constructor(private readonly transport: Transport, private readonly authenticatedHosts: AuthenticatedHosts) {}

  private owner(owner: Webview): void {
    const origin = this.hosts.has(owner) ? owner.trustedOrigin : undefined
    if (!origin || owner.contents.isDestroyed() || documentOrigin(owner.contents.getURL()) !== origin) throw new Error('browser guest: untrusted owner')
  }

  acquire(owner: Webview, workspace: unknown): { lease: string; partition: string } {
    this.owner(owner)
    if (owner.trustedNavigationPending) throw new Error('browser guest: trusted navigation pending')
    if (typeof workspace !== 'string' || !workspace.length || workspace.length > 4096) throw new Error('browser guest: invalid workspace')
    let partition = this.partitions.get(workspace)
    if (!partition) {
      partition = 'electron-browser-' + randomUUID()
      const target = session.fromPartition(partition)
      target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      target.setPermissionCheckHandler(() => false)
      target.setDevicePermissionHandler(() => false)
      target.setDisplayMediaRequestHandler((_request, callback) => callback({}))
      target.on('will-download', event => event.preventDefault())
      target.webRequest.onBeforeRequest((details, callback) => {
        let allowed = false
        try {
          const url = new URL(details.url)
          allowed = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
            ? !url.username && !url.password && !this.applicationHost(url)
            : ['about:', 'data:', 'blob:'].includes(url.protocol)
        } catch {}
        const destination = allowed && details.method === 'GET' && details.resourceType === 'mainFrame' ? portalDestination(details.url) : undefined
        const lease = destination && [...this.leases.values()].find(candidate => candidate.partition === partition && candidate.guest?.id === details.webContentsId)
        if (destination && lease && this.authenticatedHosts.ownsSession(lease.owner.contents.session)) {
          void this.preparePortal(lease, destination).then(() => callback({ cancel: lease.guest?.isDestroyed() ?? true }))
        } else {
          callback({ cancel: !allowed })
        }
      })
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID()
    this.leases.set(lease, { owner, partition, frame: owner.contents.mainFrame, attached: false })
    return { lease, partition }
  }

  private async preparePortal(lease: Lease, destination: PortalDestination): Promise<void> {
    const owner = lease.owner
    const handoff: PortalHandoff = { ...destination, expiresAt: Date.now() + 15_000 }
    lease.portal = handoff
    try {
      this.owner(owner)
      if (owner.trustedNavigationPending || lease.frame !== owner.contents.mainFrame) return
      handoff.token = await this.authenticatedHosts.readPortalToken(owner, handoff.portal)
    } catch {
      if (lease.portal === handoff) lease.portal = undefined
    }
  }

  async releaseAll(owner: Webview): Promise<void> {
    await Promise.all([...this.leases].filter(([, lease]) => lease.owner === owner).map(([id]) => this.close(id)))
  }

  async release(owner: Webview, id: unknown): Promise<void> {
    this.owner(owner)
    if (typeof id !== 'string') throw new Error('browser guest: invalid lease')
    const lease = this.leases.get(id)
    if (!lease) return
    if (lease.owner !== owner) throw new Error('browser guest: lease belongs to another owner')
    await this.close(id)
  }

  private async close(id: string): Promise<void> {
    const lease = this.leases.get(id)
    this.leases.delete(id)
    const guest = lease?.guest
    if (!guest || guest.isDestroyed()) return
    await new Promise<void>(resolve => {
      guest.once('destroyed', resolve)
      guest.close({ waitForBeforeUnload: false })
    })
  }

  private applicationHost(url: URL): boolean {
    if (['ipc.localhost', 'tauri.localhost'].includes(url.hostname)) return true
    return [...this.hosts.keys()].some(owner => {
      const host = new URL(owner.trustedOrigin)
      return url.port === host.port && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    })
  }

  private navigation(value: string): boolean {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !this.applicationHost(url)
    } catch { return false }
  }

  bind(owner: Webview): void {
    const origin = owner.trustedOrigin
    if (origin === 'null') throw new Error('browser guest: host requires a document origin')
    this.hosts.set(owner, origin)
    const contents = owner.contents
    const authenticatedSession = this.authenticatedHosts.ownsSession(contents.session)
    const attachments = new Map<number, string>()
    if (authenticatedSession) this.authenticatedHosts.watchPortalIdentity(owner, () => {
      for (const [id, lease] of this.leases) {
        if (lease.owner.trustedOrigin !== owner.trustedOrigin || (!lease.portal && !lease.portalSignedIn)) continue
        lease.portal = undefined
        void this.close(id).catch(error => console.error('browser guest cleanup failed', error))
      }
    })
    const releaseAll = () => {
      attachments.clear()
      for (const [id, lease] of this.leases) if (lease.owner === owner) void this.close(id).catch(error => console.error('browser guest cleanup failed', error))
    }
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) releaseAll() })
    contents.on('render-process-gone', releaseAll)
    owner.once('closed', () => { releaseAll(); this.hosts.delete(owner) })
    contents.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#') ? params.src.slice(12) : ''
      const lease = this.leases.get(id)
      if (owner.trustedNavigationPending || !lease || lease.owner !== owner || lease.frame !== contents.mainFrame || lease.attached || params.partition !== lease.partition || documentOrigin(contents.getURL()) !== owner.trustedOrigin) { event.preventDefault(); return }
      const instanceId: unknown = params.instanceId
      if (typeof instanceId !== 'number' || !Number.isSafeInteger(instanceId) || attachments.has(instanceId)) { event.preventDefault(); return }
      attachments.set(instanceId, id)
      lease.attached = true
      for (const key of Object.keys(preferences)) if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      Object.assign(preferences, {
        partition: lease.partition, contextIsolation: true, sandbox: true,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
        plugins: false, navigateOnDragDrop: false, disableDialogs: true, devTools: false,
      })
      if (authenticatedSession) preferences.preload = path.join(__dirname, '..', 'browser-portal.cjs')
      params.httpreferrer = ''
    })
    contents.on('did-attach-webview', (_event, guest) => {
      const instanceId = (guest as WebContents & { viewInstanceId?: number }).viewInstanceId
      const attachedId = instanceId === undefined ? undefined : attachments.get(instanceId)
      if (instanceId !== undefined) attachments.delete(instanceId)
      const attached = attachedId === undefined ? undefined : this.leases.get(attachedId)
      if (owner.trustedNavigationPending || !attachedId || !attached || attached.owner !== owner || attached.guest || attached.frame !== contents.mainFrame || guest.session !== session.fromPartition(attached.partition)) { guest.close({ waitForBeforeUnload: false }); return }
      attached.guest = guest
      if (authenticatedSession) guest.ipc.on('waterbuddy:consume-preview-login', event => {
        const handoff = attached.portal
        if (!handoff || !event.senderFrame || event.senderFrame !== guest.mainFrame || portalDestination(event.senderFrame.url)?.url !== handoff.url ||
          this.leases.get(attachedId) !== attached || attached.frame !== contents.mainFrame || owner.trustedNavigationPending ||
          contents.isDestroyed() || documentOrigin(contents.getURL()) !== owner.trustedOrigin) {
          event.returnValue = null
          return
        }
        attached.portal = undefined
        const token = handoff.expiresAt > Date.now() ? handoff.token : undefined
        if (token) attached.portalSignedIn = true
        event.returnValue = token ?? null
      })
      guest.once('destroyed', () => { this.leases.delete(attachedId) })
      guest.once('render-process-gone', () => { void this.close(attachedId).catch(error => console.error('browser guest cleanup failed', error)) })
      guest.once('dom-ready', () => {
        if (this.leases.get(attachedId) !== attached || guest.getURL() !== 'about:blank#' + attachedId) { void this.close(attachedId).catch(error => console.error('browser guest cleanup failed', error)) }
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedId ? this.leases.get(attachedId) : undefined
        if (lease?.guest === guest && !contents.isDestroyed() && lease.frame === contents.mainFrame && documentOrigin(contents.getURL()) === owner.trustedOrigin && postBody === undefined && this.navigation(url)) {
          this.transport.send('browser.openRequested', { webviewId: owner.id, lease: attachedId, url: new URL(url).href })
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', event => { if (!this.navigation(event.url)) event.preventDefault() })
      guest.on('will-redirect', (event, url) => { if (!this.navigation(url)) event.preventDefault() })
      guest.on('will-attach-webview', event => event.preventDefault())
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
  }
}
