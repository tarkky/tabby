import * as path from 'path'
import * as fs from 'fs'
import * as semver from 'semver'
import * as childProcess from 'child_process'

process.env.ARCH = ((process.env.ARCH || process.arch) === 'arm') ? 'armv7l' : (process.env.ARCH || process.arch)

import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const electronInfo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../node_modules/electron/package.json')))

// Forks on GitHub often have no tags; `git describe --tags` then fails and
// breaks yarn postinstall (install-deps). Fall back to a CI-friendly version.
//
// Constraints (must satisfy ALL):
// 1) Valid semver — electron-updater crashes on e.g. "1.0.239.ci.25"
// 2) RPM/DEB: electron-builder turns `-` into `~`. `1.0.239~ci.N` sorts
//    *older* than official `1.0.239`, so GNOME Software shows Uninstall only.
//    Bump two patches past the last tag so `1.0.240~ci.N` > `1.0.239`.
// 3) Monotonic CI id so each Package-Build is newer than the previous.
//
// Result: `1.0.240-ci.25` (semver OK) → RPM Version `1.0.240~ci.25`.
function ciBuildId () {
    return process.env.GITHUB_RUN_NUMBER
        ?? process.env.REV
        ?? childProcess.execSync('git rev-list --count HEAD', { encoding: 'utf-8' }).trim()
}

function forkCiVersionFromDescribe (describeVersion) {
    // describeVersion like "1.0.238-c68-g…" or "1.0.238"
    const lastRelease = semver.coerce(describeVersion)?.version
    if (!lastRelease) {
        return `0.0.1-ci.${ciBuildId()}`
    }
    // last tag 1.0.238 → 1.0.239 (next upstream) → 1.0.240 (fork CI base)
    const nextUpstream = semver.inc(lastRelease, 'patch')
    const forkBase = semver.inc(nextUpstream, 'patch')
    return `${forkBase}-ci.${ciBuildId()}`
}

export let version
try {
    version = childProcess.execSync('git describe --tags', { encoding: 'utf-8' })
    version = version.substring(1).trim()
    version = version.replace('-', '-c')

    if (version.includes('-c')) {
        version = forkCiVersionFromDescribe(version)
    }
} catch {
    version = `0.0.1-ci.${ciBuildId()}`
    console.warn(`[vars] git describe --tags failed; using fallback version ${version}`)
}

if (!semver.valid(version)) {
    console.warn(`[vars] version ${version} is not valid semver; forcing 0.0.1-ci fallback`)
    version = `0.0.1-ci.${ciBuildId()}`
}

export const builtinPlugins = [
    'tabby-core',
    'tabby-settings',
    'tabby-terminal',
    'tabby-web',
    'tabby-community-color-schemes',
    'tabby-ssh',
    'tabby-serial',
    'tabby-telnet',
    'tabby-local',
    'tabby-electron',
    'tabby-plugin-manager',
    'tabby-linkifier',
    'tabby-auto-sudo-password',
]

export const packagesWithDocs = [
    ['.', 'tabby-core'],
    ['terminal', 'tabby-terminal'],
    ['local', 'tabby-local'],
    ['settings', 'tabby-settings'],
]

export const allPackages = [
    ...builtinPlugins,
    'web',
    'tabby-web-demo',
]

export const bundledModules = [
    '@angular',
    '@ng-bootstrap',
]
export const electronVersion = electronInfo.version

export const keygenConfig = {
    provider: 'keygen',
    account: 'a06315f2-1031-47c6-9181-e92a20ec815e',
    channel: 'stable',
    product: {
        win32: {
            x64: 'f481b9d6-d5da-4970-b926-f515373e986f',
            arm64: '950999b9-371c-419b-b291-938c5e4d364c',
        }[process.env.ARCH],
        darwin: {
            arm64: '98fbadee-c707-4cd6-9d99-56683595a846',
            x86_64: 'f5a48841-d5b8-4b7b-aaa7-cf5bffd36461',
            x64: 'f5a48841-d5b8-4b7b-aaa7-cf5bffd36461',
        }[process.env.ARCH],
        linux: {
            x64: '7bf45071-3031-4a26-9f2e-72604308313e',
            arm64: '39e3c736-d4d4-4fbf-a201-324b7bab0d17',
            armv7l: '50ae0a82-7f47-4fa4-b0a8-b0d575ce9409',
            armhf: '7df5aa12-04ab-4075-a0fe-93b0bbea9643',
        }[process.env.ARCH],
    }[process.platform],
}

if (!keygenConfig.product) {
    throw new Error(`Unrecognized platform ${process.platform}/${process.env.ARCH}`)
}
