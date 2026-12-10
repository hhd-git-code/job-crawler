/**
 * 交付物链接回填：把 {{C12}} / {{A7}} 换成同一轮候选表里的真实链接。
 *
 * 为什么需要这一步：猎聘链接带很长的 query，候选表 300+ 条时整份文件读不进上下文
 * （实测 862 行 / 208KB 直接报「超过 25000 token」）。所以 report.mjs 额外生成一份
 * 去掉链接列的精简表供打分，交付物里的链接用占位符引用编号，由本脚本回填，
 * 避免手抄 URL 抄错。
 *
 *   node scripts/fill-links.mjs output/岗位匹配表-20261210-110000.md output/候选岗位-20261210-105351.md
 *
 * 编号：C1… = 完整候选表（与精简表同序）第 1 行；A1… = 附录第 1 行。
 * 回填后仍必须跑 check-links.mjs 逐条回查 jobs.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, usageText, failArgs } from './lib/common.mjs';

const SPEC = {
  '--help': { value: false, desc: '显示本说明' },
};
const EXAMPLE = '  node scripts/fill-links.mjs output/岗位匹配表-20261210-110000.md output/候选岗位-20261210-105351.md';

const { opts, positionals, unknown, help } = parseArgs(process.argv.slice(2), SPEC);
if (help) {
  console.log(`交付物链接回填\n\n用法：node scripts/fill-links.mjs <交付物.md> <完整候选表.md>\n\n选项：\n${usageText(SPEC)}\n\n示例：\n${EXAMPLE}`);
  process.exit(0);
}
if (unknown.length) failArgs('fill-links.mjs', SPEC, `不认识的参数：${unknown.join('、')}`, EXAMPLE);
if (positionals.length !== 2) {
  failArgs('fill-links.mjs', SPEC, `要两个文件：交付物 + 完整候选表（给了 ${positionals.length} 个）`, EXAMPLE);
}

const [deliverable, candidatesFile] = positionals;
for (const f of [deliverable, candidatesFile]) {
  if (!fs.existsSync(f)) {
    console.error(`文件不存在：${f}`);
    process.exit(1);
  }
}

/** 按未转义的 | 切表格行（单元格里的 \| 是转义，不当分隔符） */
function cells(line) {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((s) => s.trim());
}

/** 从最后一格取 [详情](url)；没有链接返回 '' */
function urlOf(c) {
  const m = (c[c.length - 1] ?? '').match(/\[详情\]\(([^)]+)\)/);
  return m ? m[1] : '';
}

// 候选表 → 编号映射。候选表与精简表同序，所以 C 编号可以直接用行号。
const map = new Map();
let inAppendix = false;
let appendixIndex = 0;
for (const line of fs.readFileSync(candidatesFile, 'utf8').split(/\r?\n/)) {
  if (line.startsWith('## 附：被行业门槛挡掉的岗位')) {
    inAppendix = true;
    continue;
  }
  if (!line.startsWith('|')) continue;
  if (/^\|\s*-{2,}/.test(line)) continue; // 表头分隔行

  const c = cells(line);
  if (!inAppendix) {
    if (!/^\d+$/.test(c[0] ?? '')) continue; // 表头
    const url = urlOf(c);
    if (url) map.set(`C${c[0]}`, url);
  } else {
    if (c[0] === '岗位') continue; // 表头
    appendixIndex++;
    const url = urlOf(c);
    if (url) map.set(`A${appendixIndex}`, url);
  }
}

if (map.size === 0) {
  console.error(`候选表里没解析到任何链接：${candidatesFile}`);
  process.exit(1);
}

let text = fs.readFileSync(deliverable, 'utf8');
const unresolved = new Set();
let filled = 0;
text = text.replace(/\{\{([CA]\d+)\}\}/g, (whole, key) => {
  const url = map.get(key);
  if (!url) {
    unresolved.add(key);
    return whole;
  }
  filled++;
  return url;
});

if (unresolved.size) {
  console.error(`❌ 有 ${unresolved.size} 个占位符在候选表里找不到，或该岗位没有链接：`);
  console.error('   ' + [...unresolved].sort().join('、'));
  console.error('   编号以同一轮的精简表为准；没有链接的岗位不要写占位符。文件未改动。');
  process.exit(1);
}
if (filled === 0) {
  console.log('没有发现 {{C#}} / {{A#}} 占位符，文件未改动。');
  process.exit(0);
}

// 临时文件 + rename，避免写到一半中断留下半截交付物
const tmp = `${deliverable}.tmp`;
fs.writeFileSync(tmp, text, 'utf8');
fs.renameSync(tmp, deliverable);
console.log(`✅ 回填 ${filled} 处链接（候选表：${path.basename(candidatesFile)}）`);
console.log(`   下一步：node scripts/check-links.mjs ${deliverable}`);
