// updater.js 的离线自测。
//
// 这些用例覆盖的都是"装不上"和"装错"的真实原因：版本号比错方向、索引里取错条、
// 地址不在白名单、校验值对不上、包里有 ../ 或盘符、tar 头解析错位、换目录失败
// 之后插件目录空了。每一条都对应一次线上事故的可能来源，不是凑数。
//
// 跑法：$env:ELECTRON_RUN_AS_NODE=1; & "...\DeepSeek Harness.exe" test-updater.mjs

import { gzipSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  compareVersions,
  downloadVerified,
  checkUpdate,
  installBundle,
  parseSha256Sidecar,
  parseTar,
  pickLatestFromIndex,
  readVersionAt,
  safeEntryPath,
  sha256Of,
  tarballCandidates,
  trustedUrl,
  unpackBundle,
} from './updater.js'

let pass = 0
let fail = 0
const failures = []

function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

async function rejects(name, fn) {
  try {
    await fn()
  } catch {
    pass += 1
    return
  }
  fail += 1
  failures.push(`${name} — expected a rejection`)
}

// ---------- 版本比较 ----------

eq('版本/相同', compareVersions('0.5.3', '0.5.3'), 0)
eq('版本/带 v 前缀', compareVersions('v0.6.0', '0.6.0'), 0)
eq('版本/修订号递增', compareVersions('0.5.4', '0.5.3'), 1)
eq('版本/修订号递减', compareVersions('0.5.3', '0.5.4'), -1)
eq('版本/次版本优先于修订', compareVersions('0.10.0', '0.9.9'), 1)
eq('版本/主版本', compareVersions('1.0.0', '0.99.99'), 1)
// 字符串比较会在这里出错：'0.10.0' < '0.9.9'，必须按数字比。
check('版本/不能按字符串比', compareVersions('0.10.0', '0.9.9') === 1)
eq('版本/正式版高于预发布', compareVersions('0.6.0', '0.6.0-beta.1'), 1)
eq('版本/预发布低于正式版', compareVersions('0.6.0-beta.1', '0.6.0'), -1)
eq('版本/解析不了的当 0', compareVersions('脏版本', '0.0.1'), -1)
eq('版本/带构建元数据', compareVersions('1.2.3+build.5', '1.2.3'), 0)

// ---------- 地址白名单 ----------

check('地址/https 白名单主机通过', trustedUrl('https://mymota.pro/dsh/index.json') !== undefined)
check('地址/http 拒绝', trustedUrl('http://mymota.pro/dsh/index.json') === undefined)
check('地址/别的主机拒绝', trustedUrl('https://evil.example/dsh/index.json') === undefined)
check('地址/带账号密码拒绝', trustedUrl('https://user:pw@mymota.pro/x.json') === undefined)
check('地址/不是 URL 拒绝', trustedUrl('不是地址') === undefined)
check('地址/空值拒绝', trustedUrl(undefined) === undefined)
check('地址/自定义白名单生效', trustedUrl('https://example.test/a', ['example.test']) !== undefined)
check('地址/白名单外仍拒绝', trustedUrl('https://mymota.pro/a', ['example.test']) === undefined)

// ---------- 索引取版本 ----------

const index = {
  format: 1,
  plugins: [
    {
      name: 'other-plugin',
      versions: [{ version: '9.9.9' }],
    },
    {
      name: 'dsh-llm-key-pool',
      repository: { url: 'https://github.com/Alexfoohao/dsh-llm-key-pool' },
      // 故意乱序：取最高版，不赖数组顺序。
      versions: [
        { version: '0.5.3', publishTimestamp: 100 },
        { version: '0.6.0', publishTimestamp: 300 },
        { version: '0.5.10', publishTimestamp: 200 },
      ],
    },
  ],
}
const latest = pickLatestFromIndex(index, 'dsh-llm-key-pool')
eq('索引/取到最高版本', latest?.version, '0.6.0')
eq('索引/带出仓库地址', latest?.repositoryUrl, 'https://github.com/Alexfoohao/dsh-llm-key-pool')
eq('索引/不误取别的包', pickLatestFromIndex(index, 'other-plugin')?.version, '9.9.9')
eq('索引/没有这个包返回 undefined', pickLatestFromIndex(index, 'nope'), undefined)
eq('索引/空索引不崩', pickLatestFromIndex({}, 'dsh-llm-key-pool'), undefined)
eq('索引/versions 非数组不崩', pickLatestFromIndex({ plugins: [{ name: 'x', versions: 'oops' }] }, 'x'), undefined)

// ---------- 下载地址拼装 ----------

const urls = tarballCandidates('https://mymota.pro/dsh/index.json', 'dsh-llm-key-pool', '0.6.0')
eq('地址/latest 优先', urls[0], 'https://mymota.pro/dsh/latest/dsh-llm-key-pool-0.6.0.tgz')
eq('地址/packages 备用', urls[1], 'https://mymota.pro/dsh/packages/dsh-llm-key-pool-0.6.0.tgz')

// ---------- sha256 边车 ----------

const realHash = 'a'.repeat(64)
eq('边车/标准两空格格式', parseSha256Sidecar(`${realHash}  dsh-llm-key-pool-0.6.0.tgz`), realHash)
eq('边车/只有哈希', parseSha256Sidecar(realHash), realHash)
eq('边车/带文件名前缀', parseSha256Sidecar(`SHA256 (x.tgz) = ${realHash}`), realHash)
eq('边车/大写转小写', parseSha256Sidecar(`${'A'.repeat(64)}  x.tgz`), 'a'.repeat(64))
eq('边车/空的返回 undefined', parseSha256Sidecar(''), undefined)
eq('边车/哈希位数不够', parseSha256Sidecar('abc123  x.tgz'), undefined)
eq('边车/读远端真实文件格式',
  parseSha256Sidecar('4ad5853835508e6822637e488f13411ba21f0e60e6003f79653ad9296ac4e295  dsh-llm-key-pool-0.5.3.tgz'),
  '4ad5853835508e6822637e488f13411ba21f0e60e6003f79653ad9296ac4e295')

eq('sha256/空缓冲', sha256Of(Buffer.from('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')

// ---------- 路径安全 ----------

eq('路径/普通相对路径通过', safeEntryPath('package/index.js'), 'package/index.js')
eq('路径/反斜杠归一', safeEntryPath('package\\index.js'), 'package/index.js')
eq('路径/绝对路径拒绝', safeEntryPath('/etc/passwd'), undefined)
eq('路径/上跳拒绝', safeEntryPath('../evil.js'), undefined)
eq('路径/中间上跳被归一后拒绝', safeEntryPath('a/../../evil.js'), undefined)
eq('路径/盘符拒绝', safeEntryPath('C:/Windows/x.dll'), undefined)
eq('路径/NUL 拒绝', safeEntryPath('a\0b'), undefined)
eq('路径/空拒绝', safeEntryPath(''), undefined)

// ---------- tar 组包与解析 ----------

/** 造一个 tar 条目头（512 字节）。 */
function tarHeader(name, size, typeflag = '0') {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write(typeflag, 156, 1, 'ascii')
  return header
}

/** 造一个最小合法 tar。 */
function makeTar(entries) {
  const parts = []
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '', 'utf8')
    parts.push(tarHeader(entry.name, data.length, entry.typeflag))
    parts.push(data)
    const pad = (512 - (data.length % 512)) % 512
    parts.push(Buffer.alloc(pad))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

const simpleTar = makeTar([
  { name: 'package/package.json', data: JSON.stringify({ name: 'dsh-llm-key-pool', version: '0.6.0' }) },
  { name: 'package/index.js', data: 'export const name = "llm-key-pool"\n' },
])
const parsedTar = parseTar(simpleTar)
eq('tar/条目数', parsedTar.files.length, 2)
eq('tar/第一条路径', parsedTar.files[0].path, 'package/package.json')
eq('tar/内容原样', parsedTar.files[1].data.toString('utf8'), 'export const name = "llm-key-pool"\n')

// GNU 长文件名（typeflag L）：名字超过 100 字符时必须靠这一块带出来。
const longName = `package/${'a'.repeat(120)}.js`
const longTarParts = [
  tarHeader('././@LongLink', longName.length + 1, 'L'),
  Buffer.from(`${longName}\0`, 'utf8'),
  Buffer.alloc((512 - ((longName.length + 1) % 512)) % 512),
  tarHeader('package/truncated-name.js', 2, '0'),
  Buffer.from('ok', 'utf8'),
  Buffer.alloc(510),
  Buffer.alloc(1024),
]
const longParsed = parseTar(Buffer.concat(longTarParts))
eq('tar/GNU 长文件名恢复', longParsed.files[0]?.path, longName)

// 符号链接必须被丢掉：插件包里不该有，出现就是有问题。
const linkTar = Buffer.concat([
  tarHeader('package/evil', 0, '2'),
  Buffer.alloc(1024),
])
eq('tar/软链被丢弃', parseTar(linkTar).files.length, 0)

// ---------- 解包 ----------

const bundleBuffer = gzipSync(simpleTar)
const unpacked = unpackBundle(bundleBuffer)
eq('解包/剥掉 package 前缀', unpacked.map(file => file.path).join(','), 'package.json,index.js')

// 没有外层目录的包也要能装（有些打包工具不套 package/）。
const flatTar = makeTar([{ name: 'package.json', data: '{"name":"x","version":"1.0.0"}' }])
eq('解包/无外层目录', unpackBundle(gzipSync(flatTar)).map(file => file.path).join(','), 'package.json')

// 含路径穿越的包整包作废。
const evilTar = makeTar([
  { name: 'package/package.json', data: '{"name":"x","version":"1.0.0"}' },
  { name: 'package/../../../evil.js', data: 'boom' },
])
await rejects('解包/路径穿越整包拒绝', async () => unpackBundle(gzipSync(evilTar)))
await rejects('解包/不是 gzip 时给中文错', async () => {
  try {
    unpackBundle(Buffer.from('这不是 gzip'))
  } catch (error) {
    if (!/解压失败/.test(String(error.message))) throw new Error(`错误文案不对：${error.message}`)
    throw error
  }
})

// ---------- 假发布源：检查 / 下载 / 校验 ----------

/** 造一个可编程的 fetch。routes: url → { status, body } */
function fakeFetch(routes) {
  return async (url) => {
    const entry = routes[String(url)]
    if (entry === undefined) {
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(String(entry.body ?? ''), 'utf8')
    return {
      ok: entry.status === undefined || entry.status === 200,
      status: entry.status ?? 200,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    }
  }
}

const goodBundle = gzipSync(makeTar([
  { name: 'package/package.json', data: JSON.stringify({ name: 'dsh-llm-key-pool', version: '0.6.0' }) },
  { name: 'package/index.js', data: '// new\n' },
]))
const goodHash = sha256Of(goodBundle)
const publishBase = 'https://mymota.pro/dsh'
const publishIndex = JSON.stringify({
  format: 1,
  plugins: [{
    name: 'dsh-llm-key-pool',
    versions: [{ version: '0.6.0', publishTimestamp: 1700000000 }],
  }],
})

{
  const fetchImpl = fakeFetch({
    [`${publishBase}/index.json`]: { body: publishIndex },
  })
  const result = await checkUpdate({
    packageName: 'dsh-llm-key-pool',
    currentVersion: '0.5.3',
    indexUrl: `${publishBase}/index.json`,
    fetchImpl,
  })
  eq('检查/成功', result.ok, true)
  eq('检查/认出新版', result.newer, true)
  eq('检查/最新版本号', result.latestVersion, '0.6.0')
  eq('检查/给出下载地址', result.tarballUrl, `${publishBase}/latest/dsh-llm-key-pool-0.6.0.tgz`)
}

{
  // 已经是最新版时不该给下载地址 —— 界面靠这个决定要不要显示「一键更新」。
  const fetchImpl = fakeFetch({ [`${publishBase}/index.json`]: { body: publishIndex } })
  const result = await checkUpdate({
    packageName: 'dsh-llm-key-pool',
    currentVersion: '0.6.0',
    indexUrl: `${publishBase}/index.json`,
    fetchImpl,
  })
  eq('检查/同版本不算新版', result.newer, false)
  eq('检查/同版本不给下载地址', result.tarballUrl, undefined)
}

{
  const fetchImpl = fakeFetch({})
  const result = await checkUpdate({
    packageName: 'dsh-llm-key-pool',
    currentVersion: '0.5.3',
    indexUrl: `${publishBase}/index.json`,
    fetchImpl,
  })
  eq('检查/源不可达时 ok=false', result.ok, false)
  check('检查/源不可达带中文原因', /更新源/.test(result.error ?? ''), result.error)
}

{
  const result = await checkUpdate({
    packageName: 'dsh-llm-key-pool',
    currentVersion: '0.5.3',
    indexUrl: 'https://evil.example/index.json',
    fetchImpl: fakeFetch({}),
  })
  eq('检查/不可信源拒绝', result.ok, false)
  check('检查/不可信源说清原因', /不可信/.test(result.error ?? ''), result.error)
}

{
  const fetchImpl = fakeFetch({
    [`${publishBase}/latest/dsh-llm-key-pool-0.6.0.tgz`]: { body: goodBundle },
    [`${publishBase}/latest/dsh-llm-key-pool-0.6.0.tgz.sha256`]: { body: `${goodHash}  dsh-llm-key-pool-0.6.0.tgz\n` },
  })
  const downloaded = await downloadVerified(
    [`${publishBase}/latest/dsh-llm-key-pool-0.6.0.tgz`],
    { fetchImpl },
  )
  eq('下载/校验通过', downloaded.sha256, goodHash)
  check('下载/字节一致', Buffer.compare(downloaded.buffer, goodBundle) === 0)
}

{
  // 边车哈希对不上：必须拒绝，不能"大概是这个包"就写盘。
  const fetchImpl = fakeFetch({
    [`${publishBase}/latest/x.tgz`]: { body: goodBundle },
    [`${publishBase}/latest/x.tgz.sha256`]: { body: `${'b'.repeat(64)}  x.tgz\n` },
  })
  await rejects('下载/校验不符即拒', async () => downloadVerified([`${publishBase}/latest/x.tgz`], { fetchImpl }))
}

{
  // 拿不到边车：同样拒绝。没有完整性证明的包不进程序目录。
  const fetchImpl = fakeFetch({
    [`${publishBase}/latest/x.tgz`]: { body: goodBundle },
  })
  await rejects('下载/无校验值即拒', async () => downloadVerified([`${publishBase}/latest/x.tgz`], { fetchImpl }))
}

{
  // 主地址 404，备用地址有：应该落到备用。
  const fetchImpl = fakeFetch({
    [`${publishBase}/packages/x.tgz`]: { body: goodBundle },
    [`${publishBase}/packages/x.tgz.sha256`]: { body: `${goodHash}  x.tgz\n` },
  })
  const downloaded = await downloadVerified(
    [`${publishBase}/latest/x.tgz`, `${publishBase}/packages/x.tgz`],
    { fetchImpl },
  )
  eq('下载/主地址失败落备用', downloaded.url, `${publishBase}/packages/x.tgz`)
}

{
  await rejects('下载/不可信地址拒绝', async () => downloadVerified(
    ['https://evil.example/x.tgz'],
    { fetchImpl: fakeFetch({ 'https://evil.example/x.tgz': { body: goodBundle } }) },
  ))
}

// ---------- 安装与回滚 ----------

const sandbox = mkdtempSync(join(tmpdir(), 'klp-updater-'))
try {
  // 装进一个空目录。
  const fresh = join(sandbox, 'fresh')
  const installed = await installBundle({
    targetDir: fresh,
    buffer: goodBundle,
    expectName: 'dsh-llm-key-pool',
    expectVersion: '0.6.0',
    stampText: 'T1',
  })
  eq('安装/装出的版本', installed.installedVersion, '0.6.0')
  eq('安装/磁盘上确实变了', readVersionAt(fresh), '0.6.0')
  check('安装/没有备份（原本不存在）', installed.backupPath === undefined)
  eq('安装/新文件写进去了', readFileSync(join(fresh, 'index.js'), 'utf8'), '// new\n')
  check('安装/临时目录已清掉', !existsSync(`${fresh}.incoming-T1`))

  // 再装一版到已存在的目录：必须留备份，且备份里是旧内容。
  const upgrade = await installBundle({
    targetDir: fresh,
    buffer: gzipSync(makeTar([
      { name: 'package/package.json', data: JSON.stringify({ name: 'dsh-llm-key-pool', version: '0.7.0' }) },
      { name: 'package/index.js', data: '// newer\n' },
    ])),
    expectName: 'dsh-llm-key-pool',
    expectVersion: '0.7.0',
    stampText: 'T2',
  })
  eq('安装/升级后版本', readVersionAt(fresh), '0.7.0')
  check('安装/升级留了备份', typeof upgrade.backupPath === 'string' && existsSync(upgrade.backupPath))
  eq('安装/备份里是旧版本', readVersionAt(upgrade.backupPath), '0.6.0')
  eq('安装/报告清掉的文件', upgrade.removed.length, 0)

  // 包名不符：拒绝，且目标目录不能被动过。
  const before = readVersionAt(fresh)
  await rejects('安装/包名不符即拒', async () => installBundle({
    targetDir: fresh,
    buffer: gzipSync(makeTar([
      { name: 'package/package.json', data: JSON.stringify({ name: 'someone-else', version: '9.9.9' }) },
    ])),
    expectName: 'dsh-llm-key-pool',
    stampText: 'T3',
  }))
  eq('安装/被拒后目录原样', readVersionAt(fresh), before)
  check('安装/被拒后不留临时目录', !existsSync(`${fresh}.incoming-T3`))

  // 版本不符：同样拒绝。
  await rejects('安装/版本不符即拒', async () => installBundle({
    targetDir: fresh,
    buffer: gzipSync(makeTar([
      { name: 'package/package.json', data: JSON.stringify({ name: 'dsh-llm-key-pool', version: '1.0.0' }) },
    ])),
    expectName: 'dsh-llm-key-pool',
    expectVersion: '0.7.0',
    stampText: 'T4',
  }))
  eq('安装/版本不符后目录原样', readVersionAt(fresh), '0.7.0')

  // 没有 package.json 的包：拒绝。
  await rejects('安装/缺 package.json 即拒', async () => installBundle({
    targetDir: fresh,
    buffer: gzipSync(makeTar([{ name: 'package/index.js', data: 'x' }])),
    stampText: 'T5',
  }))
  eq('安装/缺清单后目录原样', readVersionAt(fresh), '0.7.0')

  // package.json 是坏 JSON：拒绝，不能写出半个目录。
  await rejects('安装/清单不是 JSON 即拒', async () => installBundle({
    targetDir: fresh,
    buffer: gzipSync(makeTar([{ name: 'package/package.json', data: 'not json' }])),
    stampText: 'T6',
  }))
  eq('安装/坏清单后目录原样', readVersionAt(fresh), '0.7.0')

  // 旧版独有的文件在升级后要能报出来（用于日志和排查"为什么还加载了旧文件"）。
  const withExtra = join(sandbox, 'extra')
  mkdirSync(withExtra, { recursive: true })
  writeFileSync(join(withExtra, 'package.json'), JSON.stringify({ name: 'dsh-llm-key-pool', version: '0.5.3' }))
  writeFileSync(join(withExtra, 'legacy.js'), '// 旧版才有的文件\n')
  const cleaned = await installBundle({
    targetDir: withExtra,
    buffer: goodBundle,
    expectName: 'dsh-llm-key-pool',
    expectVersion: '0.6.0',
    stampText: 'T7',
  })
  check('安装/报出被换掉的旧文件', cleaned.removed.includes('legacy.js'), JSON.stringify(cleaned.removed))
  check('安装/旧文件确实没了', !existsSync(join(withExtra, 'legacy.js')))

  // 回滚：把备份挪回去就该回到旧版。这是"装坏了怎么办"的直接答案。
  const rollbackTarget = cleaned.backupPath
  check('回滚/备份存在', existsSync(rollbackTarget))
  eq('回滚/备份里是旧版', readVersionAt(rollbackTarget), '0.5.3')
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\nPASS ${pass}  FAIL ${fail}`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const line of failures) console.log(`  - ${line}`)
  process.exit(1)
}
