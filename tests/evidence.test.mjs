import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { collectEvidence, prepareEvidence } from '../src/evidence.mjs'

test('evidence tracks created, modified, deleted files and runs local checks', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pilot-ev-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  process.env.AGY_DSH_PILOT_HOME = path.join(tmpDir, 'pilot-home')

  const ws = path.join(tmpDir, 'repo')
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'v1')
  fs.writeFileSync(path.join(ws, 'remove.txt'), 'bye')
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'ignored.js'), 'ignored')

  prepareEvidence({
    runId: 'prun-ev-1',
    cwd: ws,
    checks: [
      `"${process.execPath}" -e "console.log('check ok')"`,
      `"${process.execPath}" -e "console.error('boom'); process.exit(2)"`,
    ],
  })

  // 模拟 DSH 在工作区内执行文件改动
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'v2-longer-content')
  fs.unlinkSync(path.join(ws, 'remove.txt'))
  fs.writeFileSync(path.join(ws, 'added.py'), 'print("hello")')
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'new-ignored.js'), 'skip')

  const ev = collectEvidence('prun-ev-1')
  assert.equal(ev.source, 'agy-dsh-pilot')
  assert.deepEqual(ev.changes.created, ['added.py'])
  assert.deepEqual(ev.changes.modified, ['keep.txt'])
  assert.deepEqual(ev.changes.deleted, ['remove.txt'])
  assert.equal(ev.checks.length, 2)
  assert.equal(ev.checks[0].passed, true)
  assert.match(ev.checks[0].output_tail, /check ok/)
  assert.equal(ev.checks[1].passed, false)
  assert.equal(ev.checks[1].exit_code, 2)
  assert.equal(ev.all_checks_passed, false)
})
