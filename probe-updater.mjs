// 拿线上真实发布源跑一遍更新链路，不改任何文件。
// 跑法：$env:ELECTRON_RUN_AS_NODE=1; & "...\DeepSeek Harness.exe" probe-updater.mjs

import { checkUpdate, downloadVerified, unpackBundle, sha256Of } from './updater.js'

const packageName = 'dsh-llm-key-pool'

const result = await checkUpdate({ packageName, currentVersion: '0.0.1' })
console.log('check:', JSON.stringify(result, null, 2))

if (result.ok && result.newer) {
  const downloaded = await downloadVerified([result.tarballUrl, result.tarballUrlFallback])
  console.log('downloaded:', downloaded.url, downloaded.buffer.length, 'bytes')
  console.log('sha256:', downloaded.sha256, '== local', sha256Of(downloaded.buffer))
  const files = unpackBundle(downloaded.buffer)
  console.log('unpacked files:', files.length)
  for (const file of files) console.log('  ', file.path, file.data.length)
}

// 已经是最新版时不该再报更新。
const same = await checkUpdate({ packageName, currentVersion: result.latestVersion })
console.log('same-version newer =', same.newer)
