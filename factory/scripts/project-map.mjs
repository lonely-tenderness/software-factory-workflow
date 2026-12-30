#!/usr/bin/env node
// project-map.mjs — 生成项目精简地图（Q53）：结构骨架 + 入口探测 + 文档指针。
// 用法: node project-map.mjs [projectDir] [--out <file>]
// 只读扫描，不改项目文件；输出 markdown 到 stdout 或 --out 指定文件。

import fs from 'node:fs'
import path from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', 'target',
  '__pycache__', '.venv', 'venv', 'env', '.idea', '.vscode', 'coverage',
  '.scratch', 'tmp', 'temp', '.turbo', '.cache', 'vendor',
])
const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle']
const DOC_HINTS = ['AGENTS.md', 'README.md', 'VERIFICATION.md', 'CODING_STANDARDS.md', 'GLOSSARY.md']
const TEST_DIRS = ['test', 'tests', '__tests__', 'spec', 'e2e']

function walk(dir, depth, maxDepth, out) {
  if (depth > maxDepth) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.github') continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      out.dirs.push(full)
      walk(full, depth + 1, maxDepth, out)
    } else {
      out.files.push(full)
    }
  }
}

function countFiles(dir) {
  let n = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) n += countFiles(full)
      else n++
    }
  } catch {}
  return n
}

function rel(root, p) { return path.relative(root, p).split(path.sep).join('/') }

export function buildProjectMap(root) {
  const top = { dirs: [], files: [] }
  walk(root, 0, 2, top)

  const lines = []
  lines.push(`# Project Map — ${path.basename(root)}`)
  lines.push('')
  lines.push(`> 由 project-map.mjs 自动生成于 ${new Date().toISOString().slice(0, 10)}；结构变化后重跑刷新。`)
  lines.push('> 职责描述需人工/AI 补充；本文件只保证结构与入口指针不漂移。')
  lines.push('')

  const topDirs = fs.readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
    .map(e => e.name)
    .sort()

  // 文档指针
  const docs = DOC_HINTS.filter(d => fs.existsSync(path.join(root, d)))
  if (docs.length) {
    lines.push('## 关键文档')
    for (const d of docs) lines.push(`- \`${d}\``)
    lines.push('')
  }

  // 清单文件与入口探测（根目录 + 一层子目录，覆盖 monorepo）
  const manifestHits = []
  const manifestScan = [root, ...topDirs.map(d => path.join(root, d))]
  for (const dir of manifestScan) {
    for (const m of MANIFESTS) {
      if (fs.existsSync(path.join(dir, m))) {
        const rd = rel(root, dir)
        manifestHits.push((rd ? rd + '/' : '') + m)
      }
    }
  }
  lines.push('## 技术栈与入口')
  if (!manifestHits.length) lines.push('- 未检测到常见清单文件（package.json/pyproject.toml 等）')
  for (const relPath of manifestHits) {
    lines.push(`- \`${relPath}\``)
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'))
      if (relPath.endsWith('package.json')) {
        if (j.name) lines.push(`  - name: ${j.name}`)
        if (j.main) lines.push(`  - main: ${j.main}`)
        for (const s of ['dev', 'build', 'test', 'check']) {
          if (j.scripts?.[s]) lines.push(`  - ${s}: ${j.scripts[s]}`)
        }
      }
    } catch {}
  }
  lines.push('')

  // 顶层目录结构（两级）
  lines.push('## 目录结构')
  for (const d of topDirs) {
    const dirPath = path.join(root, d)
    const n = countFiles(dirPath)
    // 第二级子目录
    let subs = []
    try {
      subs = fs.readdirSync(dirPath, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
        .map(e => `${e.name}/(${countFiles(path.join(dirPath, e.name))})`)
        .slice(0, 8)
    } catch {}
    lines.push(`- \`${d}/\` — ${n} files${subs.length ? ` ｜ ${subs.join(' ')}` : ''}`)
  }
  lines.push('')

  // 测试目录探测
  const testHits = []
  const collect = (dir, depth) => {
    if (depth > 3) return
    let es
    try { es = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of es) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (TEST_DIRS.includes(e.name)) testHits.push(rel(root, full) + '/')
      collect(full, depth + 1)
    }
  }
  collect(root, 0)
  if (testHits.length) {
    lines.push('## 测试位置')
    for (const t of [...new Set(testHits)].slice(0, 15)) lines.push(`- \`${t}\``)
    lines.push('')
  }

  // 常见入口文件
  const entryCandidates = ['main.py', 'app.py', 'index.ts', 'index.js', 'main.go', 'src/main.rs', 'manage.py']
  const found = entryCandidates.map(e => path.join(root, e)).filter(p => fs.existsSync(p))
  // backend/app/main.py 类 FastAPI 入口
  for (const p of top.files) {
    const r = rel(root, p)
    if (/^(backend\/app\/main\.py|src\/main\.(ts|js)|app\/(main|app)\.py)$/.test(r)) found.push(r)
  }
  if (found.length) {
    lines.push('## 疑似入口')
    for (const f of [...new Set(found)]) lines.push(`- \`${f}\``)
    lines.push('')
  }

  lines.push('---')
  lines.push('*人工补充区：在此下方记录模块职责、核心约束、修改某功能通常涉及的位置。*')
  return lines.join('\n') + '\n'
}

function main() {
  const args = process.argv.slice(2)
  const root = path.resolve(args.find(a => !a.startsWith('--')) ?? process.cwd())
  const outIdx = args.indexOf('--out')
  const outFile = outIdx >= 0 ? args[outIdx + 1] : null
  const md = buildProjectMap(root)
  if (outFile) {
    fs.writeFileSync(outFile, md)
    console.log(`written: ${outFile} (${md.length} bytes)`)
  } else {
    process.stdout.write(md)
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('project-map.mjs')) {
  main()
}
