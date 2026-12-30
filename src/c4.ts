// Turns a C4 model (model.json, written by agents) into diagrams, with code,
// not by asking a model to draw. That makes the output reproducible and lets
// us refuse a model that is inconsistent or unsourced:
//   - every id is unique; every relationship points at something that exists
//   - every person, internal system, container and relationship cites evidence
// Outputs (in the workspace, c4/):
//   context.mmd              system landscape (Mermaid C4Context)
//   containers/<system>.mmd  containers of each internal system (Mermaid C4Container)
//   workspace.dsl            the same model for Structurizr
//   index.md                 everything in one page, with evidence, conflicts and warnings
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const Id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/, 'ids are letters, digits and _, starting with a letter');
const Evidence = z.object({
  kind: z.enum(['confluence', 'repo', 'diagram', 'web', 'requester']),
  ref: z.string().min(2).describe('Page title or URL, file path (@repos/...), diagram file, or "answer to Q2"'),
  quote: z.string().max(400).optional().describe('The exact words or config line that shows it'),
});
const Container = z.object({
  id: Id, name: z.string().min(1), technology: z.string().default(''), description: z.string().default(''),
  type: z.enum(['service', 'web', 'database', 'queue', 'job', 'storage', 'other']).default('service'),
  evidence: z.array(Evidence).default([]),
});
const System = z.object({
  id: Id, name: z.string().min(1), description: z.string().default(''), owner: z.string().optional(),
  external: z.boolean().default(false), evidence: z.array(Evidence).default([]), containers: z.array(Container).default([]),
});
const Person = z.object({ id: Id, name: z.string().min(1), description: z.string().default(''), evidence: z.array(Evidence).default([]) });
const Relationship = z.object({
  from: Id, to: Id, description: z.string().min(1), technology: z.string().optional(),
  confidence: z.enum(['confirmed', 'likely', 'conflict']).default('likely'), evidence: z.array(Evidence).default([]),
});
export const C4Model = z.object({
  title: z.string().min(1),
  people: z.array(Person).default([]),
  systems: z.array(System).min(1),
  relationships: z.array(Relationship).default([]),
  conflicts: z.array(z.object({ about: z.string(), note: z.string(), evidence: z.array(Evidence).default([]) })).default([]),
});
export type C4ModelT = z.infer<typeof C4Model>;

export interface BuildReport { ok: boolean; errors: string[]; warnings: string[]; files: string[]; stats: Record<string, number> }

const q = (s: string | undefined) => (s ?? '').replace(/"/g, "'").replace(/\s+/g, ' ').trim();

/**
 * fragment: check one system's part of the model (system.json from a dossier):
 * relationships may point at systems described elsewhere, and nothing is rendered.
 */
export function buildC4(workspace: string, modelPath = 'model.json', opts: { fragment?: boolean } = {}): BuildReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const file = path.join(workspace, modelPath);
  if (!fs.existsSync(file)) return { ok: false, errors: [`${modelPath} does not exist`], warnings, files: [], stats: {} };
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { ok: false, errors: [`${modelPath} is not valid JSON: ${(e as Error).message}`], warnings, files: [], stats: {} }; }
  const parsed = C4Model.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.slice(0, 40).map((i) => `${i.path.join('.')}: ${i.message}`), warnings, files: [], stats: {} };
  }
  const m = parsed.data;

  // ---- consistency ----
  const kinds = new Map<string, 'person' | 'system' | 'container'>();
  const parentOf = new Map<string, string>();
  const add = (id: string, k: 'person' | 'system' | 'container') => { if (kinds.has(id)) errors.push(`id "${id}" is used more than once`); kinds.set(id, k); };
  m.people.forEach((p) => add(p.id, 'person'));
  for (const s of m.systems) {
    add(s.id, 'system');
    for (const c of s.containers) { add(c.id, 'container'); parentOf.set(c.id, s.id); }
  }
  for (const p of m.people) if (!p.evidence.length) errors.push(`person ${p.id} has no evidence`);
  for (const s of m.systems) {
    if (!s.external && !s.evidence.length) errors.push(`system ${s.id} has no evidence`);
    if (!s.external && !s.containers.length) warnings.push(`system ${s.id} has no containers (container diagram will be empty)`);
    for (const c of s.containers) if (!c.evidence.length) errors.push(`container ${c.id} has no evidence`);
    const ev = new Set(s.evidence.map((e) => e.kind));
    if (!s.external && ev.size === 1) warnings.push(`system ${s.id} is supported by one kind of source only (${[...ev][0]})`);
  }
  const seen = new Set<string>();
  m.relationships.forEach((r, i) => {
    const unknown = (id: string, side: string) => `relationship ${i + 1} (${r.from} -> ${r.to}): unknown "${side}" id ${id}`;
    if (!kinds.has(r.from)) (opts.fragment ? warnings : errors).push(unknown(r.from, 'from') + (opts.fragment ? ' (described in another dossier?)' : ''));
    if (!kinds.has(r.to)) (opts.fragment ? warnings : errors).push(unknown(r.to, 'to') + (opts.fragment ? ' (described in another dossier?)' : ''));
    if (r.from === r.to) errors.push(`relationship ${i + 1} points from ${r.from} to itself`);
    if (!r.evidence.length) errors.push(`relationship ${r.from} -> ${r.to} has no evidence`);
    if (r.confidence === 'likely') warnings.push(`relationship ${r.from} -> ${r.to} is only "likely": confirm it in config or code`);
    if (r.confidence === 'conflict') warnings.push(`relationship ${r.from} -> ${r.to} is marked as a conflict between sources`);
    const key = `${r.from}>${r.to}>${r.description}`;
    if (seen.has(key)) warnings.push(`relationship ${r.from} -> ${r.to} "${r.description}" appears twice`);
    seen.add(key);
  });
  const stats = {
    people: m.people.length, systems: m.systems.length, internal_systems: m.systems.filter((s) => !s.external).length,
    containers: m.systems.reduce((n, s) => n + s.containers.length, 0), relationships: m.relationships.length, conflicts: m.conflicts.length,
  };
  if (errors.length) return { ok: false, errors, warnings, files: [], stats };
  if (opts.fragment) return { ok: true, errors, warnings, files: [], stats };

  // ---- render ----
  const outDir = path.join(workspace, 'c4');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'containers'), { recursive: true });
  const files: string[] = [];
  const write = (rel: string, text: string) => { fs.writeFileSync(path.join(outDir, rel), text); files.push(`c4/${rel}`); };
  const sysOf = (id: string) => (kinds.get(id) === 'container' ? parentOf.get(id)! : id);
  const style = (r: { confidence: string }) => (r.confidence === 'confirmed' ? '' : r.confidence === 'conflict' ? ' [CONFLICT]' : ' [likely]');

  // Landscape: container-level relationships lifted to system level, de-duplicated.
  const lifted = new Map<string, { from: string; to: string; labels: Set<string>; tech: Set<string>; conf: string }>();
  for (const r of m.relationships) {
    const from = sysOf(r.from), to = sysOf(r.to);
    if (from === to) continue;
    const k = `${from}>${to}`;
    const e = lifted.get(k) ?? { from, to, labels: new Set(), tech: new Set(), conf: 'confirmed' };
    e.labels.add(r.description);
    if (r.technology) e.tech.add(r.technology);
    if (r.confidence !== 'confirmed') e.conf = r.confidence === 'conflict' || e.conf === 'conflict' ? 'conflict' : 'likely';
    lifted.set(k, e);
  }
  const ctx = ['C4Context', `  title ${q(m.title)}: system landscape`];
  for (const p of m.people) ctx.push(`  Person(${p.id}, "${q(p.name)}", "${q(p.description)}")`);
  for (const s of m.systems) ctx.push(`  ${s.external ? 'System_Ext' : 'System'}(${s.id}, "${q(s.name)}", "${q(s.description)}${s.owner ? ` (owner: ${q(s.owner)})` : ''}")`);
  for (const e of lifted.values()) {
    const label = [...e.labels].slice(0, 2).join('; ') + (e.labels.size > 2 ? ` (+${e.labels.size - 2})` : '');
    ctx.push(`  Rel(${e.from}, ${e.to}, "${q(label)}${style({ confidence: e.conf })}"${e.tech.size ? `, "${q([...e.tech].join(', '))}"` : ''})`);
  }
  write('context.mmd', ctx.join('\n') + '\n');

  const containerKeyword = (t: string) => (t === 'database' || t === 'storage' ? 'ContainerDb' : t === 'queue' ? 'ContainerQueue' : 'Container');
  for (const s of m.systems.filter((x) => !x.external && x.containers.length)) {
    const own = new Set(s.containers.map((c) => c.id));
    const rels = m.relationships.filter((r) => own.has(r.from) || own.has(r.to) || r.from === s.id || r.to === s.id);
    const others = new Set<string>();
    rels.forEach((r) => [r.from, r.to].forEach((id) => { if (!own.has(id) && id !== s.id) others.add(id); }));
    const lines = ['C4Container', `  title ${q(s.name)}: containers`];
    for (const id of others) {
      const k = kinds.get(id);
      if (k === 'person') { const p = m.people.find((x) => x.id === id)!; lines.push(`  Person(${id}, "${q(p.name)}", "${q(p.description)}")`); }
      else if (k === 'system') { const o = m.systems.find((x) => x.id === id)!; lines.push(`  ${o.external ? 'System_Ext' : 'System'}(${id}, "${q(o.name)}", "${q(o.description)}")`); }
      else { const o = m.systems.find((x) => x.id === parentOf.get(id))!; const c = o.containers.find((x) => x.id === id)!; lines.push(`  ${containerKeyword(c.type)}_Ext(${id}, "${q(c.name)} (${q(o.name)})", "${q(c.technology)}", "${q(c.description)}")`); }
    }
    lines.push(`  System_Boundary(${s.id}_boundary, "${q(s.name)}") {`);
    for (const c of s.containers) lines.push(`    ${containerKeyword(c.type)}(${c.id}, "${q(c.name)}", "${q(c.technology)}", "${q(c.description)}")`);
    lines.push('  }');
    for (const r of rels) lines.push(`  Rel(${r.from === s.id ? `${s.id}_boundary` : r.from}, ${r.to === s.id ? `${s.id}_boundary` : r.to}, "${q(r.description)}${style(r)}"${r.technology ? `, "${q(r.technology)}"` : ''})`);
    write(`containers/${s.id}.mmd`, lines.join('\n') + '\n');
  }

  // Structurizr DSL
  const dsl = ['workspace {', '  model {'];
  for (const p of m.people) dsl.push(`    ${p.id} = person "${q(p.name)}" "${q(p.description)}"`);
  for (const s of m.systems) {
    dsl.push(`    ${s.id} = softwareSystem "${q(s.name)}" "${q(s.description)}" {${s.external ? '\n      tags "External"' : ''}`);
    for (const c of s.containers) dsl.push(`      ${c.id} = container "${q(c.name)}" "${q(c.description)}" "${q(c.technology)}"${c.type === 'database' || c.type === 'storage' ? ' {\n        tags "Database"\n      }' : ''}`);
    dsl.push('    }');
  }
  for (const r of m.relationships) dsl.push(`    ${r.from} -> ${r.to} "${q(r.description)}${style(r)}"${r.technology ? ` "${q(r.technology)}"` : ''}`);
  dsl.push('  }', '  views {', '    systemLandscape "Landscape" {', '      include *', '      autolayout lr', '    }');
  for (const s of m.systems.filter((x) => !x.external && x.containers.length)) dsl.push(`    container ${s.id} "${s.id}_containers" {`, '      include *', '      autolayout lr', '    }');
  dsl.push('    styles {', '      element "External" {', '        background #999999', '      }', '      element "Database" {', '        shape Cylinder', '      }', '    }', '  }', '}');
  write('workspace.dsl', dsl.join('\n') + '\n');

  // One readable page
  const evid = (e: z.infer<typeof Evidence>[]) => e.map((x) => `${x.kind}: ${x.ref}${x.quote ? ` ("${q(x.quote)}")` : ''}`).join('<br>') || '—';
  const md = [`# ${m.title}`, '', `${stats.internal_systems} internal systems, ${stats.systems - stats.internal_systems} external, ${stats.containers} containers, ${stats.relationships} relationships.`, '',
    '## System landscape', '', '```mermaid', ctx.join('\n'), '```', ''];
  for (const s of m.systems.filter((x) => !x.external && x.containers.length)) {
    md.push(`## ${s.name}`, '', s.description, '', '```mermaid', fs.readFileSync(path.join(outDir, 'containers', `${s.id}.mmd`), 'utf8').trim(), '```', '',
      '| Container | Technology | Evidence |', '|---|---|---|', ...s.containers.map((c) => `| ${c.name} | ${c.technology} | ${evid(c.evidence)} |`), '');
  }
  md.push('## Relationships and their evidence', '', '| From | To | What | Confidence | Evidence |', '|---|---|---|---|---|',
    ...m.relationships.map((r) => `| ${r.from} | ${r.to} | ${q(r.description)} | ${r.confidence} | ${evid(r.evidence)} |`), '');
  if (m.conflicts.length) md.push('## Conflicts between sources', '', ...m.conflicts.map((c) => `- **${c.about}**: ${c.note}<br>${evid(c.evidence)}`), '');
  if (warnings.length) md.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');
  write('index.md', md.join('\n'));

  return { ok: true, errors, warnings, files, stats };
}
