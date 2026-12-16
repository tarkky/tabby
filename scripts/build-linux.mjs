#!/usr/bin/env node
/* eslint-disable @typescript-eslint/prefer-nullish-coalescing */
import { build as builder } from 'electron-builder'
import * as vars from './vars.mjs'

const isTag = (process.env.GITHUB_REF || '').startsWith('refs/tags/')

process.env.ARCH = (process.env.ARCH || process.arch) === 'arm' ? 'armv7l' : process.env.ARCH || process.arch

// electron-builder → fpm --iteration (RPM/DEB Release). Prefer digits-only.
process.env.BUILD_NUMBER = vars.rpmRelease

console.log(`[build-linux] app=${vars.version} rpm=${vars.rpmVersion}-${vars.rpmRelease}`)

builder({
    dir: true,
    linux: ['deb', 'tar.gz', 'rpm', 'pacman', 'appimage'],
    armv7l: process.env.ARCH === 'armv7l',
    arm64: process.env.ARCH === 'arm64',
    config: {
        npmRebuild: false,
        buildNumber: vars.rpmRelease,
        extraMetadata: {
            version: vars.version,
        },
        // Override sanitized Version=`1.0.240~ci.N` with clean Version=`1.0.240`
        // so Release=`N` drives upgrades (GNOME Software Update, not Install).
        rpm: {
            fpm: [
                '--rpm-rpmbuild-define',
                '_build_id_links none',
                '--replaces',
                'terminus-terminal',
                '--version',
                vars.rpmVersion,
            ],
        },
        deb: {
            fpm: [
                '--replaces',
                'terminus-terminal',
                '--version',
                vars.rpmVersion,
            ],
        },
        publish: process.env.KEYGEN_TOKEN ? [
            vars.keygenConfig,
            {
                provider: 'github',
                channel: `latest-${process.env.ARCH}`,
            },
        ] : undefined,
    },
    publish: (process.env.KEYGEN_TOKEN && isTag) ? 'always' : 'never',
}).catch(e => {
    console.error(e)
    process.exit(1)
})
