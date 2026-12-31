const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r || !r.ok) throw new Error((r && r.error) || '알 수 없는 오류');
  return r.data;
}

const EVENTS = new Set([
  'backend:changed',
  'hw:changed',
  'engine:progress',
  'models:changed',
  'chat:status',
  'vision:progress',
  'pull:progress',
  'pull:done',
  'recs:status',
  'recs:data',
  'sessions:changed',
  'chat:chunk',
  'chat:done',
  'agent:message',
  'agent:approval',
  'agent:tool',
  'monitor:data',
  'media:engine',
  'media:pull',
  'media:queue',
  'media:zipping',
  'media:job',
  'media:changed',
  'media:catalog',
  'media:loraPull',
  'update:state',
  'app:closing',
]);

contextBridge.exposeInMainWorld('api', {
  backend: {
    status: () => call('backend:status'),
  },
  notices: () => call('app:notices'),
  update: {
    state: () => call('update:state'),
    check: () => call('update:check'),
    download: () => call('update:download'),
    install: () => call('update:install'),
    later: () => call('update:later'),
    setAuto: (on) => call('update:setAuto', on),
    openPage: () => call('update:openPage'),
  },
  engine: {
    status: () => call('engine:status'),
    install: () => call('engine:install'),
    cancel: () => call('engine:cancel'),
    checkUpdate: () => call('engine:checkUpdate'),
    update: () => call('engine:update'),
    revert: () => call('engine:revert'),
    config: () => call('engine:config'),
    setConfig: (next) => call('engine:setConfig', next),
    devices: () => call('engine:devices'),
    log: () => call('engine:log'),
    setVariant: (v) => call('engine:setVariant', v),
  },
  imports: {
    scan: () => call('import:scan'),
    run: (names) => call('import:run', names),
  },
  hw: { get: () => call('hw:get') },
  models: {
    list: () => call('models:list'),
    show: (name) => call('models:show', name),
    remove: (name) => call('models:remove', name),
    unload: (name) => call('models:unload', name),
    pull: (name) => call('models:pull', name),
    cancelPull: (name) => call('models:cancelPull', name),
    dropLeftover: (name) => call('models:dropLeftover', name),
    pulls: () => call('models:pulls'),
  },
  recs: {
    get: () => call('recs:get'),
    refresh: () => call('recs:refresh'),
  },
  sessions: {
    list: (model) => call('sessions:list', model),
    counts: () => call('sessions:counts'),
    get: (id) => call('sessions:get', id),
    create: (model, init) => call('sessions:create', model, init),
    update: (id, patch) => call('sessions:update', id, patch),
    fork: (id, model, count) => call('sessions:fork', id, model, count),
    draft: (id, text) => call('sessions:draft', id, text),
    draftNow: (all) => ipcRenderer.sendSync('sessions:draftNow', all), // [[id, 글]] — 창이 닫힐 때만
    remove: (id) => call('sessions:remove', id),
  },
  chat: {
    send: (payload) => call('chat:send', payload),
    stop: (sessionId) => call('chat:stop', sessionId),
  },
  // 대화에 붙이는 그림 · 영상 · 파일
  attach: {
    readFile: (name, bytes) => call('attach:readFile', name, bytes),
    bytes: (sessionId, file) => call('attach:bytes', sessionId, file),
    visionInfo: (model) => call('vision:info', model),
    visionPull: (model) => call('vision:pull', model),
    visionCancel: (model) => call('vision:cancel', model),
  },
  agent: {
    respond: (callId, decision) => call('agent:respond', callId, decision),
    autoApprove: (sessionId) => call('agent:autoApprove', sessionId),
    resetAutoApprove: (sessionId) => call('agent:resetAutoApprove', sessionId),
    pickFolder: (current) => call('agent:pickFolder', current),
  },
  web: {
    status: () => call('web:status'),
    setKey: (key) => call('web:setKey', key),
    clearKey: () => call('web:clearKey'),
  },
  monitor: {
    start: () => call('monitor:start'),
    stop: () => call('monitor:stop'),
  },
  // 이미지 · 영상 · 소리
  media: {
    status: () => call('media:status'),
    installEngine: (id) => call('media:installEngine', id),
    cancelEngine: (id) => call('media:cancelEngine', id),
    reinstallEngine: (id) => call('media:reinstallEngine', id),
    engineLog: (id) => call('media:engineLog', id),
    openFolder: (which) => call('media:openFolder', which),
    catalog: () => call('media:catalog'),
    refreshCatalog: () => call('media:refreshCatalog'),
    models: (kind) => call('media:models', kind),
    install: (item, quant) => call('media:install', item, quant),
    cancelInstall: (id) => call('media:cancelInstall', id),
    dropLeftover: (id) => call('media:dropLeftover', id),
    installs: () => call('media:installs'),
    remove: (id) => call('media:remove', id),
    loras: () => call('media:loras'),
    pickLora: () => call('media:pickLora'),
    importLoraHF: (spec) => call('media:importLoraHF', spec),
    cancelLoraImport: () => call('media:cancelLoraImport'),
    loraPull: () => call('media:loraPull'),
    removeLora: (file) => call('media:removeLora', file),
    generate: (payload) => call('media:generate', payload),
    control: (action, id) => call('media:control', action, id),
    state: () => call('media:state'),
    outputs: (kind, want) => call('media:outputs', kind, want),
    outputIds: (kind, want) => call('media:outputIds', kind, want),
    outputNear: (kind, id, want) => call('media:outputNear', kind, id, want),
    mark: (kind, ids, patch) => call('media:mark', kind, ids, patch),
    purge: (kind, ids) => call('media:purge', kind, ids),
    copyImage: (id) => call('media:copyImage', id),
    copyFiles: (kind, ids) => call('media:copyFiles', kind, ids),
    zip: (kind, ids) => call('media:zip', kind, ids),
    sourceBytes: (kind, file) => call('media:sourceBytes', kind, file),
    adoptPlaces: () => call('media:adoptPlaces'),
    adoptPick: () => call('media:adoptPick'),
    adoptScan: (dir) => call('media:adoptScan', dir),
    adoptRun: (keys) => call('media:adoptRun', keys),
    revealOutput: (kind, id) => call('media:revealOutput', kind, id),
    openOutputs: (kind) => call('media:openOutputs', kind),
    exportOutput: (kind, id) => call('media:exportOutput', kind, id),
    outputBytes: (kind, id) => call('media:outputBytes', kind, id),
  },
  openExternal: (url) => call('shell:open', url),
  close: (answer) => call('app:close', answer),
  on(channel, fn) {
    if (!EVENTS.has(channel)) throw new Error('unknown channel ' + channel);
    const listener = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
