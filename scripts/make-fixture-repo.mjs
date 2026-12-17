// Builds a throwaway repo (bare remote + checkout on `develop`, with ignored .env files) and
// prints its path. Used by the UI smoke run; see README.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-fixture-')))
const remote = join(workspace, 'remote.git')
const root = join(workspace, 'checkout')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

execFileSync('git', ['init', '--bare', '-q', '--initial-branch=develop', remote])
execFileSync('git', ['clone', '-q', remote, root])
git(root, 'config', 'user.email', 'smoke@atlas.local')
git(root, 'config', 'user.name', 'atlas smoke')
writeFileSync(join(root, 'README.md'), '# fixture\n')
writeFileSync(join(root, '.gitignore'), '.env\n')
writeFileSync(join(root, '.env'), 'TOKEN=from-main-checkout\n')
git(root, 'add', '-A')
git(root, 'commit', '-qm', 'init')
git(root, 'push', '-qu', 'origin', 'develop')

process.stdout.write(root)
