#!/usr/bin/env node
/**
 * One-shot helper: download Actions artifacts from a completed run and
 * attach them to (or create) the rolling prerelease tag cloud-drive-sync-ci.
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/publish-ci-release-from-run.mjs <run_id>
 */
import * as fs from 'fs'
import * as path from 'path'
import * as childProcess from 'child_process'
import * as https from 'https'

const owner = 'tarkky'
const repo = 'tabby'
const tag = 'cloud-drive-sync-ci'
const runId = process.argv[2]
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN

if (!runId || !token) {
    console.error('Need run id arg and GITHUB_TOKEN / GH_TOKEN')
    process.exit(1)
}

const outDir = path.resolve('release-staging')
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

function api (method, apiPath, body) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null
        const req = https.request({
            hostname: 'api.github.com',
            path: apiPath,
            method,
            headers: {
                'User-Agent': 'tabby-ci-release',
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
            },
        }, res => {
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                const buf = Buffer.concat(chunks)
                const text = buf.toString('utf8')
                let json = null
                try { json = text ? JSON.parse(text) : null } catch { /* raw */ }
                if (res.statusCode >= 400) {
                    reject(new Error(`${method} ${apiPath} -> ${res.statusCode}: ${text.slice(0, 500)}`))
                    return
                }
                resolve({ status: res.statusCode, json, buf, headers: res.headers })
            })
        })
        req.on('error', reject)
        if (data) req.write(data)
        req.end()
    })
}

function download (url, dest) {
    return new Promise((resolve, reject) => {
        const follow = (u, redirects = 0) => {
            const isGithubApi = /^https:\/\/api\.github\.com\//.test(u)
            const headers = {
                'User-Agent': 'tabby-ci-release',
                Accept: 'application/vnd.github+json',
            }
            // Signed Azure blob redirects reject Authorization
            if (isGithubApi) {
                headers.Authorization = `Bearer ${token}`
            }
            https.get(u, { headers }, res => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                    if (redirects > 5) return reject(new Error('too many redirects'))
                    return follow(res.headers.location, redirects + 1)
                }
                if (res.statusCode >= 400) {
                    return reject(new Error(`download ${u.slice(0, 80)} -> ${res.statusCode}`))
                }
                const file = fs.createWriteStream(dest)
                res.pipe(file)
                file.on('finish', () => file.close(() => resolve(dest)))
                file.on('error', reject)
            }).on('error', reject)
        }
        follow(url)
    })
}

const arts = await api('GET', `/repos/${owner}/${repo}/actions/runs/${runId}/artifacts?per_page=100`)
const list = arts.json.artifacts || []
console.log(`Found ${list.length} artifacts on run ${runId}`)

for (const a of list) {
    if (a.expired) {
        console.log(`skip expired ${a.name}`)
        continue
    }
    const zipPath = path.join(outDir, `${a.id}.zip`)
    const extractDir = path.join(outDir, String(a.id))
    console.log(`download ${a.name}`)
    await download(`https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${a.id}/zip`, zipPath)
    fs.mkdirSync(extractDir, { recursive: true })
    childProcess.execSync(`tar -xf "${zipPath}" -C "${extractDir}"`, { stdio: 'inherit' })
}

const assets = []
function walk (dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            walk(p)
        } else {
            assets.push(p)
        }
    }
}
for (const ent of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
        walk(path.join(outDir, ent.name))
    }
}
console.log(`Staging ${assets.length} files`)
for (const f of assets) console.log(' -', path.basename(f))

let release
try {
    release = (await api('GET', `/repos/${owner}/${repo}/releases/tags/${tag}`)).json
    console.log(`Updating existing release ${release.html_url}`)
} catch {
    release = (await api('POST', `/repos/${owner}/${repo}/releases`, {
        tag_name: tag,
        name: 'Cloud Drive Sync — CI packages',
        prerelease: true,
        draft: false,
        body: `Packages copied from Actions run ${runId}.\n\nRefresh by re-running Package-Build.`,
    })).json
    console.log(`Created release ${release.html_url}`)
}

// Delete old assets so the rolling release stays tidy
for (const old of release.assets || []) {
    console.log(`delete old asset ${old.name}`)
    await api('DELETE', `/repos/${owner}/${repo}/releases/assets/${old.id}`)
}

for (const filePath of assets) {
    const name = path.basename(filePath)
    const size = fs.statSync(filePath).size
    const urlPath = `/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`
    console.log(`upload ${name} (${size} bytes)`)
    await new Promise((resolve, reject) => {
        const data = fs.readFileSync(filePath)
        const req = https.request({
            hostname: 'uploads.github.com',
            path: urlPath,
            method: 'POST',
            headers: {
                'User-Agent': 'tabby-ci-release',
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': data.length,
            },
        }, res => {
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                if (res.statusCode >= 400) reject(new Error(`upload ${name}: ${res.statusCode} ${text.slice(0, 300)}`))
                else resolve()
            })
        })
        req.on('error', reject)
        req.write(data)
        req.end()
    })
}

console.log('Done:', release.html_url || `https://github.com/${owner}/${repo}/releases/tag/${tag}`)
