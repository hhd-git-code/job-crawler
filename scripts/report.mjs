/**
 * 候选岗位过滤与成表。
 *
 * 平台搜索相关性很差（搜「车载测试」会返回销售、讲师、船务岗位），
 * 这一步按「渠道 + 关键词黑名单 + 方向排除 + 行业门槛 + 相关度」筛一遍，
 * 输出精简候选表，交给人工/AI 做最终匹配打分。
 *
 * 默认还会剔除 output/ 下历史「岗位匹配表-*.md」里已经出现过的岗位（按岗位链接
 * 归一化后比对），避免同一岗位反复出现、反复投。要连投过的也再看，传
 * --no-exclude-seen。
 *
 *   node scripts/report.mjs
 *   node scripts/report.mjs --crawled-after 2026-10-14T06:56:57Z
 *   node scripts/report.mjs --no-exclude-seen
 *
 * 已知限制：BOSS / 猎聘 的结果页都不暴露发布时间，所以不做时效过滤 ——
 * 抓回来的数据里没有发布时间可用，强行过滤只会静默丢掉全部岗位。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  readConfig, ROOT, timestamp, parseArgs, usageText, failArgs,
} from './lib/common.mjs';
import { readJobs, JOBS_FILE } from './lib/store.mjs';

const SPEC = {
  '--crawled-after': { value: true,  desc: '只统计这个时间之后抓到的岗位（UTC，带 Z）。jobs.json 只增不删，重跑必带' },
  '--out':           { value: true,  desc: '输出文件名，相对路径落在 output/ 下。默认 候选岗位-YYYYMMDD-HHMMSS.md' },
  '--no-exclude-seen': { value: false, desc: '不剔除历史「岗位匹配表-*.md」里已出现过的岗位（默认会剔除）' },
  '--help':          { value: false, desc: '显示本说明' },
};
const EXAMPLE = `  node scripts/report.mjs
  node scripts/report.mjs --crawled-after 2026-10-14T06:56:57Z
  node scripts/report.mjs --no-exclude-seen`;

/**
 * 岗位 URL → 稳定的「站点:岗位ID」。与 check-links.mjs 用同一套规则。
 * 猎聘链接带一长串 query 参数（skId/ckId…），同一个岗位每次抓取都不同，
 * 不归一化的话历史去重会全部失效。
 */
function canonicalJobKey(url) {
  const u = String(url ?? '');
  const m =
    u.match(/zhipin\.com\/job_detail\/([\w~-]+)\.html/) ??
    u.match(/liepin\.com\/(?:job|a)\/(\d+)\.shtml/);
  if (!m) return null;
  return `${/zhipin/.test(u) ? 'boss' : 'liepin'}:${m[1]}`;
}

const { opts, positionals, unknown, missingValue, help } = parseArgs(process.argv.slice(2), SPEC);
if (help) {
  console.log(`候选岗位过滤与成表\n\n用法：node scripts/report.mjs [选项]\n\n选项：\n${usageText(SPEC)}\n\n示例：\n${EXAMPLE}`);
  process.exit(0);
}
if (missingValue.length) failArgs('report.mjs', SPEC, `${missingValue.join('、')} 后面要跟一个值`, EXAMPLE);
if (unknown.length) failArgs('report.mjs', SPEC, `不认识的参数：${unknown.join('、')}`, EXAMPLE);
if (positionals.length) failArgs('report.mjs', SPEC, `多出来的参数：${positionals.join('、')}`, EXAMPLE);

const kwCfg = readConfig('keywords.json');
const sitesCfg = readConfig('sites.json');
const rel = kwCfg.relevance;
const outName = opts.out ?? `候选岗位-${timestamp()}.md`;

// ── 只统计本轮抓到的岗位 ──
// jobs.json 是累加的（mergeJobs 只增不删），重跑时上一轮的岗位还留在里面。
// 那些岗位可能早已下架，混进报告会让人白投。传本次抓取开始的时间戳即可只统计新数据。
const crawledAfter = opts['crawled-after'] ?? null;
const crawledAfterTs = crawledAfter ? Date.parse(crawledAfter) : null;
if (crawledAfter && Number.isNaN(crawledAfterTs)) {
  console.error(`--crawled-after 不是合法时间：${crawledAfter}（示例：2026-10-14T13:00:00+08:00）`);
  process.exit(1);
}

const allJobsRaw = readJobs();

// ── 只统计启用的抓取渠道 ──
// 渠道列表的唯一真相源是 keywords.json 的 activeSites。
const activeSites = new Set(kwCfg.activeSites ?? ['boss', 'liepin']);
const allJobs = [];
const skippedBySite = {};
for (const j of allJobsRaw) {
  if (activeSites.has(j.site)) {
    allJobs.push(j);
  } else {
    const name = j.siteName ?? j.site ?? '未知';
    skippedBySite[name] = (skippedBySite[name] ?? 0) + 1;
  }
}
const skippedChannelCount = allJobsRaw.length - allJobs.length;

const jobs =
  crawledAfterTs === null
    ? allJobs
    : allJobs.filter((j) => Date.parse(j.crawledAt ?? '') >= crawledAfterTs);

if (jobs.length === 0) {
  const skippedNote = skippedChannelCount
    ? `（另有 ${skippedChannelCount} 条属于未启用渠道，已跳过：${JSON.stringify(skippedBySite)}）`
    : '';
  let reason;
  if (allJobsRaw.length === 0) {
    reason = `无数据：${JOBS_FILE} 不存在或为空。先跑 node scripts/safari-crawl.mjs`;
  } else if (crawledAfterTs !== null) {
    reason = `启用渠道共 ${allJobs.length} 条，但没有 ${crawledAfter} 之后抓到的记录 —— 抓取可能没跑成功，或时间戳传错了。`;
  } else {
    reason = `启用渠道没有岗位记录（库中共 ${allJobsRaw.length} 条，属于未启用渠道）。`;
  }
  console.error(reason + skippedNote);
  process.exit(1);
}

/** 相关性打分：strong 权重 3，medium 权重 1 */
function relevanceScore(job) {
  const hay = [job.title, job.company, (job.tags ?? []).join(' '), job.rawText].join(' ').toLowerCase();
  let score = 0;
  const hits = [];
  for (const t of rel.strong) {
    if (hay.includes(t.toLowerCase())) {
      score += 3;
      hits.push(t);
    }
  }
  let mediumHits = 0;
  for (const t of rel.medium) {
    if (hay.includes(t.toLowerCase())) {
      score += 1;
      mediumHits++;
    }
  }
  const excluded = rel.exclude.filter((t) => hay.includes(t.toLowerCase()));

  // 行业门槛：岗位描述里的汽车词，或公司本身属于汽车产业链，命中任一即通过
  const gate = (rel.domainGate?.terms ?? []).filter((t) => hay.includes(t.toLowerCase()));
  const companyHit = (rel.domainGate?.companies ?? []).filter((t) =>
    (job.company ?? '').toLowerCase().includes(t.toLowerCase())
  );
  if (companyHit.length) gate.push(...companyHit.map((c) => `公司:${c}`));

  return { score, hits, mediumHits, excluded, gate };
}

// ── 整类岗位方向剔除（如 ADAS/智驾）──
// 用标题和标签判断，不看公司名 —— 公司做智驾不代表每个岗位都是智驾。
// 英文缩写按词边界匹配，避免 "ACC" 命中 "ACCESS"、"APA" 命中 "APARTMENT" 之类。
const roleCfg = kwCfg.excludeRoles ?? { terms: [], matchIn: ['title', 'tags'] };
const roleFields = roleCfg.matchIn ?? ['title', 'tags'];
const roleTerms = roleCfg.terms ?? [];
// 正则规则用于表达「除非」：命中 pattern 且不含 unless 才剔除。
// 例：车身域控整体不投，但「座舱应用测试（仪表、车身控制、HMI）」主体是座舱，要留。
const roleRegex = (roleCfg.regex ?? []).map((r) => ({
  label: r.unless ? `${r.pattern}（除 ${r.unless}）` : r.pattern,
  re: new RegExp(r.pattern),
  unless: r.unless ? new RegExp(r.unless) : null,
}));

function termHit(text, term) {
  const hay = text.toLowerCase();
  const t = term.toLowerCase();
  return /^[a-z0-9]+$/.test(t)
    ? new RegExp(`(^|[^a-z0-9])${t}([^a-z0-9]|$)`).test(hay)
    : hay.includes(t);
}

function excludedRoleOf(job) {
  const text = roleFields
    .map((f) => (Array.isArray(job[f]) ? job[f].join(' ') : job[f] ?? ''))
    .join(' ');
  const term = roleTerms.find((t) => termHit(text, t));
  if (term) return term;
  const rule = roleRegex.find((r) => r.re.test(text) && !(r.unless && r.unless.test(text)));
  return rule ? rule.label : '';
}

const scored = [];
const gatedOut = [];
const dropped = { irrelevant: 0, excluded: 0, gated: 0, excludedRole: 0 };

for (const job of jobs) {
  const { score, hits, mediumHits, excluded, gate } = relevanceScore(job);

  if (excluded.length > 0) {
    dropped.excluded++;
    continue;
  }
  // 整类方向剔除（ADAS/智驾等）：放在行业门槛之前，避免它们出现在「被门槛挡掉」附录里
  const roleHit = excludedRoleOf(job);
  if (roleHit) {
    dropped.excludedRole++;
    continue;
  }
  // 行业门槛：一个汽车相关词都没有的，判定为非本行业。
  // 单列进 gatedOut 而不是直接丢，方便事后人工回看有没有误杀。
  if (gate.length === 0) {
    dropped.gated++;
    gatedOut.push({ ...job, _score: score, _hits: [...new Set(hits)] });
    continue;
  }
  // strong 命中 1 个，或 medium 命中 2 个以上，才算相关
  if (hits.length === 0 && mediumHits < 2) {
    dropped.irrelevant++;
    continue;
  }

  scored.push({ ...job, _score: score, _hits: [...new Set(hits)], _gate: gate });
}

gatedOut.sort((a, b) => b._score - a._score);

scored.sort((a, b) => {
  if (b._score !== a._score) return b._score - a._score;
  return (a.company ?? '').localeCompare(b.company ?? '', 'zh');
});

// ── 剔除历史岗位匹配表里已出现过的岗位 ──
// output/岗位匹配表-*.md 是历次交付物。已经列过的岗位不再进候选表，避免同一个
// 岗位反复出现、反复投。比对用归一化后的链接键（boss:<id> / liepin:<id>）；
// 解析不了链接的保留，宁多勿漏。
// 用户明确要求「连投过的也要再看」时传 --no-exclude-seen。
let seenTableCount = 0;
let seenJobCount = 0;
let excludedSeen = 0;
if (!opts['no-exclude-seen']) {
  const outDir = path.join(ROOT, 'output');
  const seen = new Set();
  if (fs.existsSync(outDir)) {
    for (const f of fs.readdirSync(outDir)) {
      if (!/^岗位匹配表-.*\.md$/.test(f)) continue;
      seenTableCount++;
      const md = fs.readFileSync(path.join(outDir, f), 'utf8');
      for (const m of md.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
        const key = canonicalJobKey(m[1]);
        if (key) seen.add(key);
      }
    }
  }
  seenJobCount = seen.size;
  const keep = (job) => {
    const key = canonicalJobKey(job.url);
    return !(key && seen.has(key));
  };
  for (let i = scored.length - 1; i >= 0; i--) {
    if (!keep(scored[i])) {
      scored.splice(i, 1);
      excludedSeen++;
    }
  }
  for (let i = gatedOut.length - 1; i >= 0; i--) {
    if (!keep(gatedOut[i])) {
      gatedOut.splice(i, 1);
      excludedSeen++;
    }
  }
}

// ── 输出 Markdown ──
/** 表格单元格转义：`|` 会打断列，换行会打断行 */
const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

const activeSiteNames = [...activeSites].map((k) => sitesCfg.sites?.[k]?.name ?? k);
// 完整表和精简版共用这一段头部，避免两边的统计口径对不上
const headerLines = [
  `生成时间：${new Date().toLocaleString('zh-CN')}`,
  `抓取渠道：${activeSiteNames.join(' / ')}` +
    (skippedChannelCount
      ? `（已跳过未启用渠道历史记录 ${skippedChannelCount} 条：${Object.entries(skippedBySite).map(([k, v]) => `${k} ${v}`).join('、')}）`
      : ''),
  `过滤条件：通过汽车行业门槛 且 相关度达标 且 不属于排除方向。` +
    `原始 ${jobs.length} 条 → 候选 ${scored.length} 条（剔除：非汽车行业 ${dropped.gated}、无关 ${dropped.irrelevant}、排除行业 ${dropped.excluded}、排除方向 ${dropped.excludedRole}` +
    (opts['no-exclude-seen'] ? '）' : `、历史岗位匹配表已列 ${excludedSeen}）`),
  ...(!opts['no-exclude-seen']
    ? [
        seenTableCount
          ? `历史去重：output/ 下 ${seenTableCount} 份岗位匹配表共 ${seenJobCount} 条岗位链接，本次剔除候选 ${excludedSeen} 条（按岗位链接去重；--no-exclude-seen 可关闭）`
          : '历史去重：output/ 下暂无岗位匹配表，本次未剔除',
      ]
    : []),
  `岗位方向排除（按标题/标签）：${roleTerms.length ? roleTerms.join('、') : '无'}`,
];
const lines = ['# 候选岗位（自动过滤后）', '', ...headerLines, ''];
// 「外包」和「猎头代招」是两回事：外包 = 不是甲方编制；猎头代招 = 多过一层、反馈慢。
lines.push('| # | 相关度 | 岗位 | 公司 | 薪资 | 地区 | 经验 | 学历 | 外包 | 猎头 | 来源 | 链接 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');

scored.forEach((j, i) => {
  const cells = [
    i + 1,
    j._score,
    cell(j.title || '—'),
    cell(j.company || '—'),
    cell(j.salary || '—'),
    cell(j.area || j.city || '—'),
    cell(j.experience || '—'),
    cell(j.degree || '—'),
    cell(j.isOutsourcing ? `是(${j.outsourcingReason})` : ''),
    j.isHeadhunter ? '是' : '',
    cell(j.siteName),
    j.url ? `[详情](${j.url})` : '—',
  ];
  lines.push(`| ${cells.join(' | ')} |`);
});

lines.push('');
lines.push(`## 相关度命中词（${scored.length} 条）`);
lines.push('');
// ⚠️ 这里和下面的附录都**不要**截断。曾经两处都写死 slice(0, 40)：
// 附录表头印着「235 条」而底下只列 40 行，看不出来少了。
// 「防止误杀」这份清单的意义全在被挡掉的那几条上（实测从中捞回过错杀的对口岗）。
scored.forEach((j, i) => {
  lines.push(`${i + 1}. **${j.title}** @ ${j.company} — 命中：${j._hits.join('、') || '（仅中等词）'}`);
});

lines.push('');
lines.push('---');
lines.push('');
lines.push(`## 附：被行业门槛挡掉的岗位（${gatedOut.length} 条，全部列出，仅供参考）`);
lines.push('');
lines.push('这些岗位没有任何汽车相关的词，大概率不相关。列出来是防止误杀——如果里面有你想要的，说明门槛该放宽。');
lines.push('');
lines.push('| 岗位 | 公司 | 薪资 | 地区 | 链接 |');
lines.push('|---|---|---|---|---|');
gatedOut.forEach((j) => {
  lines.push(
    `| ${cell(j.title || '—')} | ${cell(j.company || '—')} | ${cell(j.salary || '—')} | ${cell(j.area || '—')} | ${j.url ? `[详情](${j.url})` : '—'} |`
  );
});

const outPath = path.isAbsolute(outName) ? outName : path.join(ROOT, 'output', outName);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, lines.join('\n'), 'utf8');

// ── 精简版：去掉链接列，供 Step 5 逐条打分 ──
// 完整表的链接列带猎聘的长 query，300+ 候选时整份文件会超过单次 Read 上限
// （实测 862 行 / 208KB 直接报「超过 25000 token」）。精简版只留打分需要的字段；
// 交付物里的链接用 {{C12}} / {{A7}} 占位，最后交给 fill-links.mjs 回填，不手抄。
const outBase = outPath.replace(/\.md$/i, '');
const compactPath = `${outBase}-精简.md`;
const compact = [];
compact.push('# 候选岗位（精简版，供逐条打分）', '');
compact.push(...headerLines);
compact.push('');
compact.push(
  '> 编号 C1、C2… 对应候选表，A1、A2… 对应附录。交付物里的链接写 `[详情]({{C12}})`，' +
    '写完跑 `node scripts/fill-links.mjs <交付物> <完整候选表>` 回填 —— 不要手抄链接。'
);
compact.push('');
compact.push('| # | 相关度 | 岗位 | 公司 | 薪资 | 地区 | 经验 | 学历 | 标记 | 来源 | 链接 |');
compact.push('|---|---|---|---|---|---|---|---|---|---|---|');
scored.forEach((j, i) => {
  const mark = [j.isOutsourcing ? '外包' : '', j.isHeadhunter ? '猎头' : ''].filter(Boolean).join('·') || '—';
  compact.push(
    `| C${i + 1} | ${j._score} | ${cell(j.title || '—')} | ${cell(j.company || '—')} | ${cell(j.salary || '—')} | ` +
      `${cell(j.area || j.city || '—')} | ${cell(j.experience || '—')} | ${cell(j.degree || '—')} | ` +
      `${mark} | ${cell(j.siteName)} | ${j.url ? '有' : '—'} |`
  );
});
compact.push('');
compact.push('---', '');
compact.push(`## 附：被行业门槛挡掉的岗位（${gatedOut.length} 条，全部列出，仅供参考）`, '');
compact.push(
  '这些岗位没有任何汽车相关的词，大概率不相关。列出来是防止误杀——如果里面有你想要的，说明门槛该放宽。' +
    '从附录捞回的岗位，交付物里用 `{{A7}}` 占位（编号以本表为准）。'
);
compact.push('');
compact.push('| # | 岗位 | 公司 | 薪资 | 地区 | 链接 |');
compact.push('|---|---|---|---|---|---|');
gatedOut.forEach((j, i) => {
  compact.push(
    `| A${i + 1} | ${cell(j.title || '—')} | ${cell(j.company || '—')} | ${cell(j.salary || '—')} | ` +
      `${cell(j.area || '—')} | ${j.url ? '有' : '—'} |`
  );
});
fs.writeFileSync(compactPath, compact.join('\n'), 'utf8');

// ── 控制台摘要 ──
console.log(`原始 ${jobs.length} 条 → 候选 ${scored.length} 条`);
console.log(`  渠道：${activeSiteNames.join(' / ')}`);
if (skippedChannelCount) {
  console.log(`  已跳过未启用渠道历史记录 ${skippedChannelCount} 条：${JSON.stringify(skippedBySite)}`);
}
if (crawledAfterTs !== null) console.log(`  （--crawled-after ${crawledAfter}；启用渠道历史累计 ${allJobs.length} 条）`);
console.log(
  `  剔除：非汽车行业 ${dropped.gated}、无关 ${dropped.irrelevant}、排除行业 ${dropped.excluded}、排除方向 ${dropped.excludedRole}` +
    (opts['no-exclude-seen'] ? '' : `、历史岗位匹配表已列 ${excludedSeen}`)
);
if (!opts['no-exclude-seen']) {
  console.log(
    seenTableCount
      ? `  历史去重：${seenTableCount} 份岗位匹配表（${seenJobCount} 条链接）→ 剔除候选 ${excludedSeen} 条`
      : '  历史去重：output/ 下暂无岗位匹配表，本次未剔除'
  );
  if (scored.length === 0 && excludedSeen > 0) {
    console.log('  ⚠️ 历史去重后候选为 0：本轮岗位都已出现在历史岗位匹配表中。要完整列表加 --no-exclude-seen');
  }
}
console.log(`  （被行业门槛挡掉的 ${gatedOut.length} 条已**全部**列在报告末尾，务必扫一遍看有没有误杀）`);
console.log(`  其中外包/驻场：${scored.filter((j) => j.isOutsourcing).length} 条，猎头代招：${scored.filter((j) => j.isHeadhunter).length} 条`);
console.log(`\n输出：${outPath}`);
console.log(`精简版：${compactPath}（打分读这份；链接用 {{C#}} / {{A#}} 占位，交付前跑 fill-links.mjs 回填）`);

const bySite = {};
for (const j of scored) bySite[j.siteName] = (bySite[j.siteName] ?? 0) + 1;
console.log('  来源分布：', JSON.stringify(bySite, null, 0));
