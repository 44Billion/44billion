import { withRequestDiagnostics } from '#services/performance-diagnostics.js'
import { assertNostrDbAccess, isNostrDbAccessError } from '#services/idb/nostrdb/access.js'
import { signerStates } from '#services/signer-state.js'
import { connectSignerStatePort, connectSignerCapabilitiesPort } from './signer-state-port.js'
import { createNfileCredit } from './nfile-credit.js'
import { readSubdomainLifecycle, subdomainStorage } from '#helpers/subdomain-mapping.js'
import { personaPublicKeys, readAppPersonaPublicKeys } from '#services/personas/public-keys.js'
import { serializeError } from '#helpers/error.js'
import { connectPersonaPublicKeysPort } from './persona-public-keys-port.js'
import { instanceMetadata } from '#services/instance-metadata/index.js'
import { connectInstanceMetadataPort } from './instance-metadata-port.js'
import { toSignal } from '#f'
import { tell, reply } from './index.js'
import {
  APP_BRIDGE_ERROR_KIND,
  tagAppBridgeFileError
} from './app-bridge-error.js'
import { createAppEventStoreBridge } from './browser/app-event-store.js'
import {
  createNostrDbMaintenanceSignEvent,
  nostrDbMaintenanceOptions
} from './browser/nostrdb.js'
import { appIdToAddressObj, addressObjToAppId } from '#helpers/app.js'
import { base36NsiteToBase16, bytesToBase36Nsite } from 'libp2r2p/base36'
import { base16ToBase62, base62ToBytes } from 'libp2r2p/base62'
import { appEncode, appDecode } from 'libp2r2p/nip19'
import { tryDecodeAppUrl } from 'libp2r2p/url'
import { streamFileChunksFromDb, getFileChunksFromDb, deleteFileChunksFromDb } from '#services/idb/browser/queries/file-chunk.js'
import { getNostrDb, startGlobalChunkMaintenance } from '#services/idb/nostrdb/index.js'
import AppFileManager from '#services/app-file-manager/index.js'
import { setWebStorageItem } from '#f'
import { Base93Encoder, decode } from 'libp2r2p/base93'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToBase16 } from 'libp2r2p/base16'
import {
  ASSET_BUDGET_BACKGROUND_DENIED,
  ASSET_BUDGET_DENIED_BY_USER
} from '#services/app-asset-budget/index.js'
import { APP_FILE_CHUNK_BYTES } from '#constants/app-file.js'
import { createAppFileProgressTracker } from '#helpers/caching-progress.js'
import { streamAppFileChunks } from '#helpers/app-file-stream.js'
import NFileDownloader from '#services/nfile-downloader/index.js'
import { createRelayBridgeEndpoint } from '#services/relay-pool/bridge-endpoint.js'
import { isRelayPoolEnabled, relayRegistry, unifiedRelayPool } from '#services/relay-pool/launcher.js'
import { getEffectiveLocale, subscribeLocaleChanged } from '#i18n/index.js'
import { askNip07 } from './browser/nip07.js'
import { createObfuscateCoalescer, isEligibleObfuscateRequest } from './browser/obfuscate-coalescer.js'
import { createAppRelayAuthProvider } from './app-relay-auth.js'
import {
  readJson as readPersonaJson,
  resolvePersonaUserPks,
  readAppPersonaContext,
  resolveSelectedPersonaId
} from '#services/personas/index.js'
import { setWidgetPinnedRoute } from '#services/widgets/index.js'
import {
  guardSignerRequest,
  readSignerAccountFlags
} from './browser/signer-guard.js'
import {
  registerAppBridgeSignalFactory
} from './app-bridge-registry.js'
import {
  isActiveWorkspaceUser,
  requestSignerAttention
} from '#helpers/signer-request-attention.js'

registerAppBridgeSignalFactory(toSignal)

export const APP_BRIDGE_READY_TIMEOUT_MS = 5000
export const APP_PAGE_READY_TIMEOUT_MS = 5000
// export const APP_BRIDGE_READY_TIMEOUT_MS = 12000
// export const APP_PAGE_READY_TIMEOUT_MS = 12000
export const APP_PENDING_INDICATOR_DELAY_MS = 800

function notifySignerRequestAttention ({ kind, userPk }) {
  if (!isActiveWorkspaceUser(userPk)) return
  requestSignerAttention({ kind, userPk })
}

function resolveActivePersonaUserPks ({ appId, wsKey, instanceUserPk }) {
  return resolvePersonaUserPks(readAppPersonaContext(
    key => readPersonaJson(globalThis.localStorage, key), { appId, wsKey, instanceUserPk }
  ))
}

export function retryAppBridge (state, { isAutomatic = false } = {}) {
  if (isAutomatic) {
    console.warn(
      `[app-bridge] Automatic retry for app ${state.appId} on subdomain ${state.key}`
    )
  }
  state.ready$(false)
  state.error$(null)
  state.retryCount$(state.retryCount$() + 1)
  state.bridgeResetInitialization?.()
  if (!isAutomatic) state.bridgeResetRetry?.()
  state.schedule?.()
}

function isAssetBudgetError (error) {
  return [ASSET_BUDGET_BACKGROUND_DENIED, ASSET_BUDGET_DENIED_BY_USER].includes(error?.code)
}

function withCacheFileTimeout (promise, timeoutMs) {
  let timeoutId
  const timeoutPromise = new Promise((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(Object.assign(new Error('Caching file timed out'), { code: 'CACHE_FILE_TIMEOUT' }))
    }, timeoutMs)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId))
}

async function updateIconStorage (appId, favicon, chunks) {
  try {
    const binaryChunks = chunks.map(chunk => decode(chunk))
    const blob = new Blob(binaryChunks, { type: favicon.contentType })
    const reader = new FileReader()
    const dataUrlPromise = new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result)
      reader.onerror = reject
      reader.readAsDataURL(blob)
    })
    const dataUrl = await dataUrlPromise
    const icon = { fx: favicon.rootHash, url: dataUrl }
    setWebStorageItem(localStorage, `session_appById_${appId}_icon`, icon)
    return icon
  } catch (error) {
    console.log('Failed to update icon storage:', error)
  }
}

function listenToTrustedAppPageMessages ({
  state,
  appFiles,
  appId,
  userPkB16,
  isDefaultUser,
  guardSigner,
  cachingProgress$,
  askVault,
  onFileNotCached,
  requestAssetBudgetConfirmation,
  signal
}) {
  return function (trustedAppPagePort) {
    trustedAppPagePort.addEventListener('message', async e => {
      if (state.currentPort !== trustedAppPagePort) return
      switch (e.data.code) {
        case 'STREAM_NFILE': {
          const { entity, method, range, localOnly, requestToken, flowControlled } = e.data.payload || {}
          if (!requestToken || state.nfileDownloads.has(requestToken)) {
            reply(e, { error: new Error('INVALID_NFILE_REQUEST'), isLast: true }, { to: trustedAppPagePort })
            break
          }

          const signEvent = isDefaultUser
            ? null
            : createNostrDbMaintenanceSignEvent({
              askVault,
              pubkey: userPkB16,
              timeoutMs: 5000,
              guard: guardSigner
            })
          let cacheDb = null
          if (signEvent) {
            try {
              assertNostrDbAccess(userPkB16)
              cacheDb = getNostrDb(userPkB16, { ...nostrDbMaintenanceOptions(signEvent) })
            } catch (error) { if (!isNostrDbAccessError(error)) throw error }
          }
          let downloader
          try {
            downloader = new NFileDownloader(entity, {
              activeOwner: userPkB16,
              cacheEvent: cacheDb
                ? async event => {
                  const result = await cacheDb.add(event, {
                    mergeReplaceable: false,
                    signEvent
                  })
                  if (!result.ok) throw new Error(result.message)
                  return result
                }
                : null,
              signal
            })
            const credit = flowControlled ? createNfileCredit() : null
            if (credit) {
              const close = downloader.close.bind(downloader)
              downloader.grantRead = credit.grant
              downloader.close = () => { credit.close(); close() }
            }
            state.nfileDownloads.set(requestToken, downloader)
            const response = await downloader.open({ method, range, localOnly: localOnly === true })
            if (state.nfileDownloads.get(requestToken) !== downloader) break
            reply(e, {
              payload: { status: response.status, headers: response.headers },
              isLast: !response.body
            }, { to: trustedAppPagePort })
            if (response.body) {
              for await (const chunk of response.body) {
                if (credit && !await credit.take()) break
                if (state.nfileDownloads.get(requestToken) !== downloader) break
                reply(e, { payload: { chunk }, isLast: false }, { to: trustedAppPagePort })
              }
              if (state.nfileDownloads.get(requestToken) === downloader) {
                reply(e, { payload: { done: true }, isLast: true }, { to: trustedAppPagePort })
              }
            }
          } catch (error) {
            if (state.nfileDownloads.get(requestToken) === downloader) {
              reply(e, { error, isLast: true }, { to: trustedAppPagePort })
            }
          } finally {
            downloader?.close()
            state.nfileDownloads.delete(requestToken)
          }
          break
        }
        case 'PULL_NFILE': {
          state.nfileDownloads.get(e.data.payload?.requestToken)?.grantRead?.()
          break
        }
        case 'CANCEL_NFILE': {
          const downloader = state.nfileDownloads.get(e.data.payload?.requestToken)
          downloader?.close()
          state.nfileDownloads.delete(e.data.payload?.requestToken)
          break
        }
        case 'STREAM_APP_FILE': {
          const handleStreamError = (originalError, errorToSend = new Error('FILE_NOT_CACHED')) => {
            if (originalError) console.log(originalError)
            if (onFileNotCached && errorToSend.message !== 'HTML_FILE_NOT_CACHED' && !isAssetBudgetError(originalError) && !isAssetBudgetError(errorToSend)) {
              onFileNotCached({
                pathname: e.data.payload.pathname,
                kind: APP_BRIDGE_ERROR_KIND.FILE
              })
            }
            return reply(e, {
              error: tagAppBridgeFileError(errorToSend),
              isLast: true
            }, { to: trustedAppPagePort })
          }

          try {
            const cacheStatus = await appFiles.getFileCacheStatus(e.data.payload.pathname, null, { withMeta: true })
            if (!cacheStatus.isCached) {
              if (cacheStatus.isHtml) handleStreamError(null, new Error('HTML_FILE_NOT_CACHED'))
              else {
                let {
                  fileRootHash,
                  total: totalChunks
                } = cacheStatus
                let nextChunkIndexToStream = 0
                let hasErrored = false
                let hasSentLast = false
                let isStreaming = false
                let downloadValidated = false
                let streamRequested = false
                let streamPromise = null

                const tryStream = () => {
                  streamRequested = true
                  if (hasErrored || hasSentLast) return streamPromise ?? Promise.resolve()
                  if (isStreaming) return streamPromise
                  isStreaming = true
                  streamPromise = (async () => {
                    try {
                      do {
                        streamRequested = false
                        const streamState = await streamAppFileChunks({
                          startIndex: nextChunkIndexToStream,
                          totalChunks,
                          downloadValidated,
                          loadChunk: async index => {
                            const chunks = await getFileChunksFromDb(appId, fileRootHash, {
                              fromPos: index,
                              toPos: index
                            })
                            return chunks[0] ?? null
                          },
                          sendChunk: ({ chunk, index, isLast }) => {
                            reply(e, {
                              payload: {
                                content: chunk.evt.content,
                                ...(index === 0 && { contentType: cacheStatus.contentType })
                              },
                              isLast
                            }, { to: trustedAppPagePort })
                          },
                          sendTerminal: () => {
                            reply(e, {
                              payload: { content: '' },
                              isLast: true
                            }, { to: trustedAppPagePort })
                          }
                        })
                        nextChunkIndexToStream = streamState.nextIndex
                        totalChunks = streamState.totalChunks
                        hasSentLast = streamState.hasSentLast
                      } while (streamRequested && !hasSentLast)
                    } catch (err) {
                      hasErrored = true
                      handleStreamError(err)
                    } finally {
                      isStreaming = false
                      streamPromise = null
                    }
                  })()
                  return streamPromise
                }

                const trackProgress = createAppFileProgressTracker({
                  cachingProgress$,
                  filename: e.data.payload.pathname,
                  getTotalChunks: () => totalChunks,
                  setTotalChunks: value => { totalChunks = value },
                  isErrored: () => hasErrored,
                  markErrored: () => { hasErrored = true },
                  isStreamComplete: () => hasSentLast,
                  onError: handleStreamError
                })
                const progressCallback = async ({ chunkIndex, progress, ...report }) => {
                  if (progress >= 100) {
                    downloadValidated = true
                    if (report.total > 0) totalChunks = report.total
                  }
                  if (!trackProgress({ progress, ...report })) return
                  if (typeof chunkIndex === 'number') {
                    if (chunkIndex === nextChunkIndexToStream) await tryStream()
                  } else {
                    await tryStream()
                  }
                }

                try {
                  await tryStream()
                  if (!hasSentLast && !hasErrored) {
                    const cachePromise = appFiles.cacheFile(e.data.payload.pathname, cacheStatus.pathTag, progressCallback, {
                      assetBudget: {
                        mode: 'foreground',
                        requestConfirmation: requestAssetBudgetConfirmation
                      }
                    })
                    return await withCacheFileTimeout(cachePromise, 180000)
                  }
                } catch (err) {
                  return handleStreamError(err)
                }
              }
            }

            let i = 0
            for await (const chunk of streamFileChunksFromDb(appId, appFiles.getFileRootHash(e.data.payload.pathname))) {
              reply(e, {
                payload: {
                  content: chunk.evt.content,
                  ...(i === 0 && { contentType: cacheStatus.contentType })
                }, isLast: ++i === cacheStatus.total
              }, { to: trustedAppPagePort })
            }
          } catch (error) { return handleStreamError(error, error) }
          break
        }
      }
    }, { signal })
    trustedAppPagePort.start()
    tell(trustedAppPagePort, { code: 'BROWSER_READY', payload: null })
  }
}

export async function initAppBridge (state, {
  cachingProgress$ = state.cachingProgress$,
  askVault,
  onFileNotCached,
  requestAssetBudgetConfirmation,
  signal = null
}) {
  startGlobalChunkMaintenance()
  state.bridgeErrorHandler = onFileNotCached
  // state.userPk is the base62 workspace user key; the bridge helpers expect the
  // base36 nsite representation used by the old user-page bridge.
  const userPkB36 = bytesToBase36Nsite(
    base62ToBytes(state.userPk, { mode: 'integer', byteLength: 32 })
  )
  const userPkB16 = base36NsiteToBase16(userPkB36)
  const defaultUserPk = JSON.parse(localStorage.getItem('session_defaultUserPk'))
  const isDefaultUser = base16ToBase62(
    userPkB16,
    { mode: 'integer', minLength: 43 }
  ) === defaultUserPk
  const appAddress = appIdToAddressObj(state.appId)
  const guardSigner = ({ method, params }) => guardSignerRequest({
    method,
    params,
    account: readSignerAccountFlags(state.userPk, { defaultUserPk }),
    onAttention: kind => notifySignerRequestAttention({ kind, userPk: state.userPk })
  })
  let appFilesPromise = AppFileManager.create(state.appId, appAddress)
  state.appFilesPromise = appFilesPromise
  appFilesPromise.catch(() => {})
  const appOrigin = `${location.protocol}//${state.appSubdomain}.${location.host}`

  let cleanupFns = []
  let bridgeTimer
  let autoRetried = false
  state.bridgeRetryState = {
    onError: details => onFileNotCached({
      pathname: typeof details === 'string' ? details : details?.pathname,
      kind: APP_BRIDGE_ERROR_KIND.BRIDGE
    }),
    retry: () => retryAppBridge(state)
  }

  const startTrustedMessages = async (trustedAppPagePort) => {
    let appFiles
    try {
      appFiles = await appFilesPromise
    } catch (error) {
      state.error$(error)
      state.ready$(false)
      clearTimeout(bridgeTimer)
      onFileNotCached({ pathname: undefined, kind: APP_BRIDGE_ERROR_KIND.BRIDGE })
      return
    }
    if (signal?.aborted || state.currentPort !== trustedAppPagePort) return
    state.appFiles = appFiles
    const listen = listenToTrustedAppPageMessages({
      state,
      appFiles,
      appId: state.appId,
      userPkB16,
      isDefaultUser,
      guardSigner,
      cachingProgress$,
      askVault,
      onFileNotCached: details => onFileNotCached(details),
      requestAssetBudgetConfirmation,
      signal
    })
    listen(trustedAppPagePort)
    state.ready$(true)
    state.error$(null)
    clearTimeout(bridgeTimer)
  }

  const onReadyMessage = e => {
    if (
      e.data.code !== 'TRUSTED_IFRAME_READY' ||
      e.source !== state.trustedIframeRef$()?.contentWindow ||
      e.origin !== appOrigin
    ) return
    state.currentPortAbortController?.abort()
    state.currentPortAbortController = new AbortController()
    state.currentPort?.close()
    state.currentPort = e.ports[0]
    startTrustedMessages(state.currentPort)
  }
  window.addEventListener('message', onReadyMessage, { signal })
  cleanupFns.push(() => window.removeEventListener('message', onReadyMessage))

  const schedule = () => {
    state.ready$(false)
    state.error$(null)
    // A retry closes the old port and needs a new document/handshake. The
    // bridge identity stays stable, while the navigation URL must change.
    const assignment = readSubdomainLifecycle(subdomainStorage()).assignments[state.appSubdomain] ?? `legacy:${state.appSubdomain}`
    const trustedSrc = `//${state.appSubdomain}.${window.location.host}/~~napp?bridgeId=${encodeURIComponent(state.bridgeId)}&retry=${state.retryCount$()}&assignment=${encodeURIComponent(assignment)}`
    // A keyed manager can also be reused after the last instance briefly
    // closed. In that case its existing iframe still needs a fresh handshake.
    if (state.trustedIframeSrc$() === trustedSrc) state.trustedIframeRef$()?.setAttribute('src', trustedSrc)
    else state.trustedIframeSrc$(trustedSrc)
    clearTimeout(bridgeTimer)
    bridgeTimer = setTimeout(() => {
      if (state.ready$()) return
      if (!autoRetried) {
        autoRetried = true
        // One automatic retry. Do not clear autoRetried here: the next timeout
        // must escalate to the file-not-cached dialog instead of retrying forever.
        retryAppBridge(state, { isAutomatic: true })
        return
      }
      console.warn(
        `[app-bridge] Automatic retry did not recover; showing recovery dialog for app ${state.appId} on subdomain ${state.key}`
      )
      state.error$(new Error('App bridge did not become ready'))
      state.bridgeRetryState?.onError({
        pathname: undefined
      })
    }, APP_BRIDGE_READY_TIMEOUT_MS)
  }
  state.bridgeResetRetry = () => { autoRetried = false }
  state.bridgeResetInitialization = () => {
    AppFileManager.invalidateCachedInstance(state.appId)
    appFilesPromise = AppFileManager.create(state.appId, appAddress)
    state.appFilesPromise = appFilesPromise
    state.appFiles = null
    state.currentPortAbortController?.abort()
    state.currentPort?.close()
    state.currentPort = null
  }
  state.schedule = schedule
  schedule()

  const cleanup = () => {
    clearTimeout(bridgeTimer)
    state.currentPortAbortController?.abort()
    state.currentPort?.close()
    state.currentPort = null
    state.ready$(false)
    cleanupFns.forEach(fn => fn())
    cleanupFns = []
  }
  state.bridgeCleanup = cleanup
  return cleanup
}

function getAppMetadata (appIdParam, appAddressParam, {
  appMetadataCache,
  appFetchingState,
  timeoutMs = 1750
} = {}) {
  if (appMetadataCache.has(appIdParam)) return appMetadataCache.get(appIdParam)
  if (!appFetchingState.has(appIdParam)) {
    appFetchingState.set(appIdParam, { icon: false, name: false, promise: null })
  }
  const fetchingState = appFetchingState.get(appIdParam)
  if (fetchingState.promise) return fetchingState.promise

  appAddressParam ??= appIdToAddressObj(appIdParam)
  const metadataPromise = (async () => {
    try {
      const targetAppFiles = await AppFileManager.create(appIdParam, appAddressParam)
      const appObject = {
        id: appIdParam,
        napp: appEncode(appAddressParam),
        alias: appAddressParam.dTag || undefined
      }
      const promises = []
      if (!('icon' in appObject) && !fetchingState.icon) {
        fetchingState.icon = true
        promises.push(
          targetAppFiles.getIcon()
            .then(icon => icon && (appObject.icon = icon))
            .finally(() => { fetchingState.icon = false })
        )
      }
      if (!('name' in appObject) && !fetchingState.name) {
        fetchingState.name = true
        promises.push(
          targetAppFiles.getName()
            .then(name => name && (appObject.name = name))
            .finally(() => { fetchingState.name = false })
        )
      }
      if (promises.length > 0) {
        const combinedPromises = Promise.all(promises).then(() => appMetadataCache.set(appIdParam, appObject))
        await Promise.race([combinedPromises, new Promise(resolve => setTimeout(resolve, timeoutMs))])
      }
      appMetadataCache.set(appIdParam, appObject)
      return appObject
    } finally {
      appFetchingState.delete(appIdParam)
    }
  })()
  fetchingState.promise = metadataPromise
  return metadataPromise
}

async function getPermissionAppMetadata (appIdParam, appAddressParam, cache, fetchingState) {
  try {
    return await getAppMetadata(appIdParam, appAddressParam, {
      appMetadataCache: cache,
      appFetchingState: fetchingState,
      timeoutMs: 0
    })
  } catch (error) {
    console.warn('[app-bridge] Failed to resolve app metadata for permission dialog; using fallback', {
      appId: appIdParam,
      error
    })
    return {
      id: appIdParam,
      napp: appEncode(appAddressParam),
      alias: appAddressParam.dTag || undefined
    }
  }
}

function createAppPageMessageListener ({
  state,
  appFiles,
  appKey,
  appId,
  appAddress,
  userPkB16,
  defaultUserPk,
  askVault,
  requestPermission,
  openApp,
  onFileNotCached,
  onRouteChanged,
  requestAssetBudgetConfirmation,
  signal,
  wsKey,
  instanceKind = 'window'
}) {
  const appMetadataCache = new Map()
  const appFetchingState = new Map()

  return function (appPagePort, documentSignal = signal) {
    const record = { instanceKey: appKey, appId, wsKey, instanceUserPk: state.userPk }
    const obfuscateCoalescer = createObfuscateCoalescer({ askVault })
    const eventStoreBridge = createAppEventStoreBridge({
      ownerPubkey: userPkB16,
      appId,
      getAppMetadata: () => getAppMetadata(appId, appAddress, { appMetadataCache, appFetchingState, timeoutMs: 0 }),
      readPersonaPublicKeys: () => readAppPersonaPublicKeys(record),
      readAccountFlags: userPk => readSignerAccountFlags(userPk, { defaultUserPk }),
      getNostrDb,
      askVault,
      askNip07,
      requestPermission,
      notifySignerRequestAttention,
      reply: (event, message) => reply(event, {
        ...message,
        ...(message.error
          ? {
              error: serializeError(message.error, {
                ...message.error.context,
                ...(message.error.code ? { code: message.error.code } : {})
              })
            }
          : {})
      }, { to: appPagePort }),
      isWidget: instanceKind === 'widget'
    })
    const initialPublicKeys = connectPersonaPublicKeysPort(personaPublicKeys, {
      record, port: appPagePort, signal: documentSignal,
      onChange: keys => { eventStoreBridge.revalidateSubscriptions(keys); signerStates.invalidate() }
    })
    connectSignerStatePort({
      port: appPagePort, signal: documentSignal, ownerPubkey: userPkB16,
      readKeys: () => readAppPersonaPublicKeys(record),
      readFlags: pubkey => readSignerAccountFlags(base16ToBase62(pubkey, { mode: 'integer', minLength: 43 }), { defaultUserPk })
    })
    const signerCapabilities = connectSignerCapabilitiesPort({
      port: appPagePort, signal: documentSignal, ownerPubkey: userPkB16,
      readKeys: () => readAppPersonaPublicKeys(record)
    })
    const disposeDocumentResources = () => {
      obfuscateCoalescer.dispose()
      eventStoreBridge.dispose()
    }
    documentSignal.addEventListener('abort', disposeDocumentResources, { once: true })
    appPagePort.addEventListener('message', event => {
      if (event.data.code === 'INSTANCE_DOCUMENT_UNLOADED') disposeDocumentResources()
    }, { signal: documentSignal })
    const metadata = connectInstanceMetadataPort(instanceMetadata, {
      record: {
        instanceKey: appKey, appId, wsKey, userPk: state.userPk,
        personaId: resolveSelectedPersonaId(readAppPersonaContext(key => readPersonaJson(localStorage, key), record)),
        isWidget: instanceKind === 'widget'
      },
      port: appPagePort,
      signal: documentSignal
    })
    appPagePort.addEventListener('message', async e => {
      switch (e.data.code) {
        case 'OPEN_APP': {
          let targetAppId
          try {
            const { href } = e.data.payload
            const urlObj = new URL(href, self.location.origin)
            const pathname = urlObj.pathname
            const encodedAppPattern = /^\/(\+{1,3}[a-zA-Z0-9]{48,}|naddr1[0-9a-z]+)/
            const match = pathname.match(encodedAppPattern)
            if (!match) {
              console.error('Invalid app URL format:', href)
              break
            }
            const decodedUrl = tryDecodeAppUrl(match[1])
            if (!decodedUrl || decodedUrl.type !== 'entity') {
              console.error('Invalid app URL format:', href)
              break
            }
            const targetAppAddress = appDecode(decodedUrl.entity)
            targetAppId = addressObjToAppId(targetAppAddress)
            const targetAppMetadata = await getPermissionAppMetadata(
              targetAppId,
              targetAppAddress,
              appMetadataCache,
              appFetchingState
            )
            await requestPermission({
              app: await getPermissionAppMetadata(
                appId,
                appAddress,
                appMetadataCache,
                appFetchingState
              ),
              name: 'openApp',
              eKind: null,
              scope: '',
              meta: { targetApp: targetAppMetadata }
            })
            openApp(href)
          } catch (error) {
            try {
              let isTargetAppInstalled = false
              for (const wsKey of JSON.parse(localStorage.getItem('session_workspaceKeys')) ?? []) {
                const appKeys = JSON.parse(
                  localStorage.getItem(`session_workspaceByKey_${wsKey}_appById_${targetAppId}_appKeys`)
                )
                isTargetAppInstalled = Array.isArray(appKeys) && appKeys.length > 0
                if (isTargetAppInstalled) break
              }
              if (targetAppId && !isTargetAppInstalled) {
                setWebStorageItem(localStorage, `session_appById_${targetAppId}_icon`, undefined)
                setWebStorageItem(localStorage, `session_appById_${targetAppId}_name`, undefined)
                setWebStorageItem(localStorage, `session_appById_${targetAppId}_description`, undefined)
                setWebStorageItem(localStorage, `session_appById_${targetAppId}_relayHints`, undefined)
                const targetAppFiles = await AppFileManager.create(targetAppId)
                await targetAppFiles.clearAppFiles()
              }
            } catch (cleanupError) {
              console.error('Failed to clear rejected target app files:', cleanupError)
            }
            if (error?.message !== 'Permission denied') console.error('Error in OPEN_APP handler:', error)
          }
          break
        }
        case 'NIP07': {
          const hasScopedUserPk = Object.hasOwn(e.data.payload ?? {}, 'userPk')
          const scopedUserPkHex = e.data.payload?.userPk
          const isPeekOrGet = ['peek_public_key', 'get_public_key'].includes(e.data.payload.method)
          const isDefaultScope = e.data.payload.ns[0] === '' &&
            e.data.payload.ns.length === 1 &&
            !e.data.payload.with_shared_key
          const isHexPubkey = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
          const personaPks = () => resolveActivePersonaUserPks({
            appId,
            wsKey,
            instanceUserPk: state.userPk
          })
          const personaError = () => serializeError(
            new Error('Pubkey is not part of the app active persona'),
            { code: 'PUBKEY_NOT_IN_PERSONA' }
          )
          if (isPeekOrGet && isDefaultScope) {
            if (!hasScopedUserPk) {
              reply(e, { payload: userPkB16 }, { to: appPagePort })
              break
            }
            if (!isHexPubkey(scopedUserPkHex)) {
              reply(e, { error: personaError() }, { to: appPagePort })
              break
            }
            const targetUserPkB62 = base16ToBase62(scopedUserPkHex, { mode: 'integer', minLength: 43 })
            if (!personaPks().includes(targetUserPkB62)) {
              reply(e, { error: personaError() }, { to: appPagePort })
              break
            }
            reply(e, { payload: scopedUserPkHex }, { to: appPagePort })
            break
          }
          let targetUserPkB16 = userPkB16
          let targetUserPkB62 = state.userPk
          if (hasScopedUserPk) {
            if (!isHexPubkey(scopedUserPkHex)) {
              reply(e, { error: personaError() }, { to: appPagePort })
              break
            }
            targetUserPkB62 = base16ToBase62(scopedUserPkHex, { mode: 'integer', minLength: 43 })
            if (!personaPks().includes(targetUserPkB62)) {
              reply(e, { error: personaError() }, { to: appPagePort })
              break
            }
            targetUserPkB16 = scopedUserPkHex
          }
          const { ns, with_shared_key: withSharedKey, method, params = [] } = e.data.payload
          const appMetadata = await getAppMetadata(appId, appAddress, { appMetadataCache, appFetchingState, timeoutMs: 0 })
          const accountFlags = readSignerAccountFlags(targetUserPkB62, { defaultUserPk })
          let msg
          try {
            const singleRequest = () => askNip07((message, options) => askVault(withRequestDiagnostics(message, { reqId: e.data.reqId }), options), targetUserPkB16, { ns, withSharedKey, method, params }, {
              ...accountFlags,
              onSignerRequestAttention: kind => notifySignerRequestAttention({ kind, userPk: targetUserPkB62 }),
              requestPermission,
              app: appMetadata,
              permissionMeta: {
                ...(instanceKind === 'widget' ? { isWidget: true } : {}),
                ...(hasScopedUserPk ? { accountUserPk: scopedUserPkHex } : {})
              }
            })
            if (isEligibleObfuscateRequest({ ns, withSharedKey, method, params })) {
              msg = await obfuscateCoalescer.enqueue({
                pubkey: targetUserPkB16,
                app: appMetadata,
                params,
                accountFlags,
                onSignerRequestAttention: kind => notifySignerRequestAttention({ kind, userPk: targetUserPkB62 }),
                singleFallback: singleRequest
              })
            } else {
              msg = await singleRequest()
            }
          } catch (err) {
            msg = { error: err }
          }
          reply(e, msg, { to: appPagePort })
          break
        }
        case 'NIP07_BATCH': {
          reply(e, {
            error: Object.assign(new Error('UNSUPPORTED_METHOD'), { code: 'UNSUPPORTED_METHOD' })
          }, { to: appPagePort })
          break
        }
        case 'APP_ROUTE_CHANGED': {
          const href = e.data.payload?.href
          if (
            typeof href !== 'string' ||
            href.length === 0 ||
            href.length > 4096 ||
            !href.startsWith('/') ||
            /^\/(?:\+{1,3}[a-zA-Z0-9]{48,}|naddr1[0-9a-z]+)/.test(href)
          ) break
          if (onRouteChanged) { onRouteChanged(href); break }
          // Only live windows keep a route: ignore reports that arrive after
          // the instance was closed (e.g. a pagehide right before removal).
          let visibility
          if (instanceKind === 'widget') {
            try {
              visibility = JSON.parse(sessionStorage.getItem(`session_widgetByKey_${appKey}_visibility`))
            } catch (error) {
              console.warn('[app-bridge] Failed to parse widget instance visibility', {
                appKey,
                error
              })
            }
          } else {
            try {
              visibility = JSON.parse(sessionStorage.getItem(`session_appByKey_${appKey}_visibility`))
            } catch (error) {
              console.warn('[app-bridge] Failed to parse app instance visibility', {
                appKey,
                error
              })
            }
          }
          if (visibility !== 'open' && visibility !== 'minimized') break
          if (instanceKind === 'widget') {
            if (sessionStorage.getItem(`session_widgetByKey_${appKey}_route`) !== href) {
              setWebStorageItem(sessionStorage, `session_widgetByKey_${appKey}_route`, href)
              try {
                setWidgetPinnedRoute({
                  localStorageArea: localStorage,
                  widgetKey: appKey,
                  pinnedRoute: href
                })
              } catch (error) {
                console.warn('[app-bridge] Failed to auto-pin widget route', {
                  appKey,
                  error
                })
              }
            }
          } else if (localStorage.getItem(`session_appByKey_${appKey}_route`) !== href) {
            setWebStorageItem(localStorage, `session_appByKey_${appKey}_route`, href)
          }
          break
        }
        case 'NOSTRDB': {
          await eventStoreBridge.handle(e)
          break
        }
        case 'NOSTRDB_CANCEL': {
          eventStoreBridge.cancel(e.data.payload)
          break
        }
        case 'WINDOW_NAPP': {
          const { op } = e.data.payload || {}
          if (op === 'getPersonaPublicKeys') {
            reply(e, {
              payload: readAppPersonaPublicKeys({ appId, wsKey, instanceUserPk: state.userPk })
            }, { to: appPagePort })
            break
          }
          const error = Object.assign(
            new Error('Unknown window.napp operation'),
            { code: 'UNKNOWN_NAPP_OP' }
          )
          reply(e, { error }, { to: appPagePort })
          break
        }
        case 'AUTO_FIT': {
          const { op } = e.data.payload || {}
          const entry = state.windows.get(appKey)
          if (op === 'setMinWidth') {
            try {
              entry?.onSetMinWidth?.(e.data.payload?.minWidth)
            } catch (error) {
              console.warn('[app-bridge] Auto-fit setMinWidth callback failed', error)
            }
            break
          }
          if (op === 'done') {
            try {
              entry?.onAutoFitDone?.()
            } catch (error) {
              console.warn('[app-bridge] Auto-fit done callback failed', error)
            }
            break
          }
          const error = Object.assign(
            new Error('Unknown auto-fit operation'),
            { code: 'UNKNOWN_AUTO_FIT_OP' }
          )
          reply(e, { error }, { to: appPagePort })
          break
        }
        case 'WIDGET_DRAG': {
          const entry = state.windows.get(appKey)
          const { op, x, y, screenX, screenY } = e.data.payload || {}
          if (IS_DEVELOPMENT) {
            console.log('[widget-drag] bridge received', {
              op,
              x,
              y,
              screenX,
              screenY,
              appKey,
              hasEntry: !!entry
            })
          }
          try {
            entry?.onWidgetDrag?.({ op, x, y, screenX, screenY })
          } catch (error) {
            console.warn('[app-bridge] Widget drag callback failed', error)
          }
          break
        }
        case 'STREAM_APP_ICON': {
          try {
            const favicon = appFiles.getFaviconMetadata()
            if (!favicon) {
              const icon = await appFiles.getIcon()
              if (!icon?.url) {
                reply(e, { error: new Error('No icon'), isLast: true }, { to: appPagePort })
                break
              }
              const commaIdx = icon.url.indexOf(',')
              const mimeType = icon.url.slice(5, commaIdx).split(';')[0] || null
              const contentType = mimeType || 'application/octet-stream'
              const bytes = Uint8Array.from(atob(icon.url.slice(commaIdx + 1)), c => c.charCodeAt(0))
              const numChunks = Math.max(1, Math.ceil(bytes.length / APP_FILE_CHUNK_BYTES))
              for (let i = 0; i < numChunks; i++) {
                const content = new Base93Encoder().update(bytes.slice(i * APP_FILE_CHUNK_BYTES, (i + 1) * APP_FILE_CHUNK_BYTES)).getEncoded()
                reply(e, {
                  payload: { content, ...(i === 0 && { mimeType, contentType }) },
                  isLast: i === numChunks - 1
                }, { to: appPagePort })
              }
              break
            }

            let cacheStatus = (await appFiles.getFileCacheStatus(null, favicon.tag, { withMeta: true }))
            if (!cacheStatus.isCached) {
              await appFiles.cacheFile(null, favicon.tag, null, {
                assetBudget: {
                  mode: 'foreground',
                  requestConfirmation: requestAssetBudgetConfirmation
                }
              })
              cacheStatus = (await appFiles.getFileCacheStatus(null, favicon.tag, { withMeta: true }))
            }

            if (favicon.service === 'blossom') {
              const hasher = sha256.create()
              for await (const chunk of streamFileChunksFromDb(appId, favicon.rootHash)) {
                hasher.update(decode(chunk.evt.content))
              }
              if (bytesToBase16(hasher.digest()) !== favicon.rootHash) {
                if (favicon.rootHash) await deleteFileChunksFromDb(appId, favicon.rootHash)
                reply(e, { error: new Error('Icon hash mismatch'), isLast: true }, { to: appPagePort })
                break
              }
            }

            const currentlyCachedAppIconFxOnLs = JSON.parse(localStorage.getItem(`session_appById_${appId}_icon`))?.fx
            const shouldCacheIconOnLs = currentlyCachedAppIconFxOnLs !== favicon.rootHash
            const allChunks = []
            let i = 0
            for await (const chunk of streamFileChunksFromDb(appId, favicon.rootHash)) {
              if (shouldCacheIconOnLs) allChunks.push(chunk.evt.content)
              reply(e, {
                payload: {
                  content: chunk.evt.content,
                  ...(i === 0 && {
                    mimeType: favicon.mimeType || cacheStatus.mimeType,
                    contentType: favicon.contentType || cacheStatus.contentType
                  })
                }, isLast: ++i === cacheStatus.total
              }, { to: appPagePort })
            }

            if (allChunks.length > 0) {
              const { url } = await updateIconStorage(appId, favicon, allChunks)
              if (appMetadataCache.has(appId)) {
                const cachedMetadata = appMetadataCache.get(appId)
                cachedMetadata.icon = { fx: favicon.rootHash, url }
              }
            }
          } catch (error) {
            console.log(error.stack)
            reply(e, { error, isLast: true }, { to: appPagePort })
          }
          break
        }
        case 'CACHE_APP_FILE': {
          try {
            const progressCallback = ({ progress, error }) => {
              if (error) {
                if (onFileNotCached && !isAssetBudgetError(error)) {
                  onFileNotCached({
                    pathname: e.data.payload.pathname,
                    kind: APP_BRIDGE_ERROR_KIND.FILE
                  })
                }
                reply(e, {
                  error: tagAppBridgeFileError(error),
                  isLast: true
                }, { to: appPagePort })
              } else {
                reply(e, { payload: progress, isLast: progress >= 100 }, { to: appPagePort })
              }
            }
            appFiles.cacheFile(e.data.payload.pathname, null, progressCallback, {
              assetBudget: {
                mode: 'foreground',
                requestConfirmation: requestAssetBudgetConfirmation
              }
            })
          } catch (error) {
            if (onFileNotCached && !isAssetBudgetError(error)) {
              onFileNotCached({
                pathname: e.data.payload.pathname,
                kind: APP_BRIDGE_ERROR_KIND.FILE
              })
            }
            reply(e, {
              error: tagAppBridgeFileError(error),
              isLast: true
            }, { to: appPagePort })
          }
          break
        }
      }
    }, { signal: documentSignal })
    appPagePort.start()
    const widgetEntry = state.windows.get(appKey)
    if (widgetEntry) widgetEntry.widgetPort = appPagePort
    tell(appPagePort, {
      code: 'BROWSER_READY',
      payload: {
        locale: getEffectiveLocale(),
        bridgeId: state.bridgeId,
        isWidget: instanceKind === 'widget',
        instanceMetadata: metadata,
        personaPublicKeys: initialPublicKeys,
        signerCapabilities,
        relayUrls: relayRegistry.urls(),
        relayPoolEnabled: isRelayPoolEnabled()
      }
    })
    const unsubscribeLocale = subscribeLocaleChanged(locale => {
      tell(appPagePort, { code: 'LOCALE_CHANGED', payload: { locale } })
    })
    documentSignal.addEventListener('abort', () => {
      unsubscribeLocale()
      const entry = state.windows.get(appKey)
      if (entry?.widgetPort === appPagePort) entry.widgetPort = null
    }, { once: true })
  }
}

// Appends the launcher-internal bridge marker to an app iframe URL. The app
// subdomain service worker reads it to route the very first document request
// to the trusted iframe of the same tab; the injected app-page script strips
// it from the URL before the app's own scripts run.
function withBridgeMarker (route, bridgeId) {
  const hashIndex = route.indexOf('#')
  const hash = hashIndex === -1 ? '' : route.slice(hashIndex)
  const base = hashIndex === -1 ? route : route.slice(0, hashIndex)
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}~~bridgeId=${encodeURIComponent(bridgeId)}${hash}`
}

export function initAppWindow (state, {
  appKey,
  initialRoute,
  appIframeRef$,
  appIframeSrc$,
  askVault,
  requestPermission,
  openApp,
  onFileNotCached,
  onRouteChanged,
  requestAssetBudgetConfirmation,
  onAppReady,
  signal,
  wsKey,
  instanceKind = 'window'
}) {
  const appAddress = appIdToAddressObj(state.appId)
  const userPkB36 = bytesToBase36Nsite(
    base62ToBytes(state.userPk, { mode: 'integer', byteLength: 32 })
  )
  const userPkB16 = base36NsiteToBase16(userPkB36)
  const defaultUserPk = JSON.parse(localStorage.getItem('session_defaultUserPk'))
  const appOrigin = `${location.protocol}//${state.appSubdomain}.${location.host}`
  let currentAppPagePort = null
  let relayEndpoint = null
  let ac = null
  const relayAuthMetadataCache = new Map()
  const relayAuthFetchingState = new Map()
  const relayAuthProvider = createAppRelayAuthProvider({
    appId: state.appId,
    appAddress,
    appKey,
    wsKey,
    instanceUserPk: state.userPk,
    defaultUserPk,
    askVault,
    resolveAppMetadata: () => getAppMetadata(state.appId, appAddress, {
      appMetadataCache: relayAuthMetadataCache,
      appFetchingState: relayAuthFetchingState,
      timeoutMs: 0
    }),
    notifySignerRequestAttention,
    readPublicKeys: readAppPersonaPublicKeys
  })

  const listen = createAppPageMessageListener({
    state,
    appFiles: state.appFiles,
    appKey,
    appId: state.appId,
    appAddress,
    userPkB16,
    defaultUserPk,
    askVault,
    requestPermission,
    openApp,
    onFileNotCached,
    onRouteChanged,
    requestAssetBudgetConfirmation,
    signal,
    wsKey,
    instanceKind
  })

  const onAppReadyMessage = e => {
    if (
      signal.aborted || e.data.code !== 'APP_IFRAME_READY' ||
      e.source !== appIframeRef$()?.contentWindow ||
      e.origin !== appOrigin
    ) return
    // The `useTask` caller waits for the iframe ref after close/reopen. Check
    // against the current contentWindow rather than a captured frame so a
    // reloaded or recreated iframe cannot send APP_IFRAME_READY to a stale
    // listener.
    ac?.abort()
    ac = new AbortController()
    currentAppPagePort?.close()
    relayEndpoint?.dispose()
    currentAppPagePort = e.ports[0]
    listen(currentAppPagePort, ac.signal)
    relayEndpoint = e.ports[1]
      ? createRelayBridgeEndpoint({
        port: e.ports[1],
        pool: unifiedRelayPool,
        owner: 'app',
        auth: relayAuthProvider
      })
      : null
    onAppReady?.()
  }
  const abortDocument = () => {
    ac?.abort()
    currentAppPagePort?.close()
    currentAppPagePort = null
    relayEndpoint?.dispose()
    relayEndpoint = null
  }
  signal.addEventListener('abort', abortDocument, { once: true })
  window.addEventListener('message', onAppReadyMessage, { signal })

  const route = withBridgeMarker(
    `//${state.appSubdomain}.${window.location.host}${initialRoute || ''}`,
    state.bridgeId
  )
  // Retrying the bridge replaces the app-page listener even when its route
  // stays the same. A signal write of the same URL is deduplicated, so explicitly
  // navigate that existing iframe to obtain a new document and MessagePort.
  if (appIframeSrc$() === route) appIframeRef$()?.setAttribute('src', route)
  else appIframeSrc$(route)

  return function cleanup () {
    window.removeEventListener('message', onAppReadyMessage)
    signal.removeEventListener('abort', abortDocument)
    abortDocument()
  }
}
