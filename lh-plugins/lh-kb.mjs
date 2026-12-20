/**
 * 本地知识库 / 模板检索（仿 dsh kb-sieve 能力子集）：
 * 仅 `astro dev` / 本地一体服务可用。知识库与模板都跟当前空间。
 */
import fs from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../builtin/session/space-context.mjs';
import { resolveContentRoot } from '../builtin/session/space-layout.mjs';
import {
  deleteKnowledgeDocument,
  getKnowledgeCategories,
  knowledgeGenerationContext,
  listKnowledgeDocuments,
  readKnowledgeDocument,
  renameKnowledgeDocument,
  saveValidatedKnowledgeGeneration,
  searchKnowledgeDocuments,
  updateKnowledgeCategories,
  validateKnowledgeGeneration,
  writeKnowledgeDocument,
} from '../builtin/knowledge/service.mjs';
import { DOC_ROOT_DIRS } from './lh-project-docs.mjs';
import { isPluginOnInSpace } from './plugin-prompts.mjs';

const PREFIX = '/__tb_kb';
const ROOTS = [DOC_ROOT_DIRS.knowledge.dirName, DOC_ROOT_DIRS.templates.dirName];
const MAX_RESULTS = 12;
const SNIPPET_LEN = 180;
const MAX_READ_CHARS = 24_000;

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function walkMd(absDir, relRoot, out) {
  if (!fs.existsSync(absDir)) return;
  for (const name of fs.readdirSync(absDir)) {
    if (name.startsWith('.')) continue;
    const abs = path.join(absDir, name);
    const rel = path.posix.join(relRoot, name.split(path.sep).join('/'));
    const st = fs.statSync(abs);
    if (st.isDirectory()) walkMd(abs, rel, out);
    else if (st.isFile() && name.endsWith('.md')) out.push({ abs, rel });
  }
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { title: '', body: raw, description: '' };
  const fm = m[1];
  const body = m[2] ?? '';
  const title = (fm.match(/^title:\s*(.+)$/m)?.[1] ?? '').replace(/^['"]|['"]$/g, '').trim();
  const description = (fm.match(/^description:\s*(.+)$/m)?.[1] ?? '')
    .replace(/^['"]|['"]$/g, '')
    .trim();
  const category = (fm.match(/^category:\s*(.+)$/m)?.[1] ?? '').replace(/^['"]|['"]$/g, '').trim();
  return { title, description, category, body };
}

function rootForKbTop() {
  return getDataRoot();
}

function listDocs() {
  const files = [];
  for (const root of ROOTS) {
    // 内容目录可能被归进分组文件夹；rel 仍用内容根名，检索路径不受物理位置影响
    walkMd(resolveContentRoot(rootForKbTop(root), root).abs, root, files);
  }
  return files.map(({ abs, rel }) => {
    let raw = '';
    try {
      raw = fs.readFileSync(abs, 'utf8');
    } catch {
      raw = '';
    }
    const meta = parseFrontmatter(raw);
    return {
      path: rel,
      title: meta.title || path.basename(rel, '.md'),
      description: meta.description || '',
      category: meta.category || '',
      body: meta.body,
      raw,
    };
  });
}

function safeRelPath(rel) {
  const n = String(rel ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
  if (!n || n.includes('..') || n.includes('\0')) return null;
  const top = n.split('/')[0];
  if (!ROOTS.includes(top)) return null;
  if (!n.endsWith('.md')) return null;
  return n;
}

/**
 * @returns {import('vite').Plugin}
 */
export function lhKbPlugin() {
  return {
    name: 'lh-kb',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';
        if (!url.startsWith(PREFIX)) return next();

        try {
          if (url === `${PREFIX}/health` && req.method === 'GET') {
            const docs = listDocs();
            return sendJson(res, 200, {
              ok: true,
              mode: 'fs',
              roots: ROOTS,
              docCount: docs.length,
            });
          }

          const root = getDataRoot();
          const enabled = isPluginOnInSpace('knowledge', root);
          const libraryEnabled = isPluginOnInSpace('knowledgeLib', root);
          const generationEnabled = isPluginOnInSpace('knowledgeGen', root);
          const requireEither = () => {
            if (!enabled && !libraryEnabled) {
              return sendJson(res, 403, {
                ok: false,
                error: '请开启「知识库检索」或「知识库管理」',
              });
            }
          };
          const requireLibrary = () => {
            if (!libraryEnabled) {
              return sendJson(res, 403, { ok: false, error: '请开启「知识库管理」' });
            }
          };
          const requireGeneration = () => {
            if (!generationEnabled || !libraryEnabled) {
              return sendJson(res, 403, {
                ok: false,
                error: '请同时开启「生成知识库」和「知识库管理」',
              });
            }
          };
          const parseBody = async (req) => JSON.parse((await readBody(req)) || '{}');

          if (url === `${PREFIX}/mcp/search` && req.method === 'POST') {
            const blocked = requireEither();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...searchKnowledgeDocuments(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/mcp/read` && req.method === 'POST') {
            const blocked = requireEither();
            if (blocked) return blocked;
            const body = await parseBody(req);
            const fileName = String(body.path || '').replace(/^知识库管理\//, '');
            return sendJson(res, 200, {
              ok: true,
              ...readKnowledgeDocument(root, fileName),
            });
          }
          if (url === `${PREFIX}/manage/list` && req.method === 'POST') {
            const blocked = requireLibrary();
            if (blocked) return blocked;
            return sendJson(res, 200, { ok: true, ...listKnowledgeDocuments(root) });
          }
          if (url === `${PREFIX}/manage/read` && req.method === 'POST') {
            const blocked = requireLibrary();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...readKnowledgeDocument(root, (await parseBody(req)).path),
            });
          }
          if (url === `${PREFIX}/manage/write` && req.method === 'POST') {
            const blocked = requireLibrary();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...writeKnowledgeDocument(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/manage/rename` && req.method === 'POST') {
            const blocked = requireLibrary();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...renameKnowledgeDocument(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/manage/delete` && req.method === 'POST') {
            const blocked = requireLibrary();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...deleteKnowledgeDocument(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/categories` && req.method === 'GET') {
            if (!libraryEnabled && !generationEnabled) {
              return sendJson(res, 403, { ok: false, error: '请开启知识库管理或生成知识库' });
            }
            return sendJson(res, 200, { ok: true, ...getKnowledgeCategories(root) });
          }
          if (url === `${PREFIX}/categories/update` && req.method === 'POST') {
            if (!libraryEnabled && !generationEnabled) {
              return sendJson(res, 403, { ok: false, error: '请开启知识库管理或生成知识库' });
            }
            return sendJson(res, 200, {
              ok: true,
              ...updateKnowledgeCategories(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/generate/context` && req.method === 'POST') {
            const blocked = requireGeneration();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...knowledgeGenerationContext(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/generate/validate` && req.method === 'POST') {
            const blocked = requireGeneration();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...validateKnowledgeGeneration(root, await parseBody(req)),
            });
          }
          if (url === `${PREFIX}/generate/save` && req.method === 'POST') {
            const blocked = requireGeneration();
            if (blocked) return blocked;
            return sendJson(res, 200, {
              ok: true,
              ...saveValidatedKnowledgeGeneration(root, await parseBody(req)),
            });
          }

          if (url === `${PREFIX}/search` && req.method === 'POST') {
            const blocked = requireEither();
            if (blocked) return blocked;
            const body = JSON.parse((await readBody(req)) || '{}');
            const q = String(body.query ?? '')
              .trim()
              .toLowerCase();
            const scope = String(body.scope ?? 'all').toLowerCase();
            const docs = listDocs().filter((d) => {
              if (scope === 'knowledge')
                return d.path.startsWith(`${DOC_ROOT_DIRS.knowledge.dirName}/`);
              if (scope === 'templates')
                return d.path.startsWith(`${DOC_ROOT_DIRS.templates.dirName}/`);
              return true;
            });
            if (!q) {
              return sendJson(res, 200, {
                results: docs.slice(0, MAX_RESULTS).map((d) => ({
                  path: d.path,
                  title: d.title,
                  category: d.category,
                  description: d.description,
                  snippet: (d.description || d.body).slice(0, SNIPPET_LEN),
                })),
                query: body.query,
              });
            }
            const scored = [];
            for (const d of docs) {
              const hay = [d.path, d.title, d.category, d.description, d.body]
                .join('\n')
                .toLowerCase();
              const idx = hay.indexOf(q);
              if (idx < 0) continue;
              const fromBody = d.body.toLowerCase().indexOf(q);
              let snippet = d.description || '';
              if (fromBody >= 0) {
                const start = Math.max(0, fromBody - 40);
                snippet = d.body.slice(start, start + SNIPPET_LEN).replace(/\s+/g, ' ');
              } else if (!snippet) {
                snippet = d.body.slice(0, SNIPPET_LEN).replace(/\s+/g, ' ');
              }
              scored.push({
                path: d.path,
                title: d.title,
                category: d.category,
                description: d.description,
                snippet,
                score: idx,
              });
            }
            scored.sort((a, b) => a.score - b.score);
            return sendJson(res, 200, {
              results: scored.slice(0, MAX_RESULTS).map(({ score: _s, ...rest }) => rest),
              query: body.query,
            });
          }

          if (url === `${PREFIX}/read` && req.method === 'POST') {
            const blocked = requireEither();
            if (blocked) return blocked;
            const body = JSON.parse((await readBody(req)) || '{}');
            const rel = safeRelPath(body.path);
            if (!rel) return sendJson(res, 400, { error: 'invalid path' });
            const abs = path.join(rootForKbTop(rel.split('/')[0]), ...rel.split('/'));
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
              return sendJson(res, 404, { error: 'not found', path: rel });
            }
            const raw = fs.readFileSync(abs, 'utf8');
            const meta = parseFrontmatter(raw);
            const truncated = raw.length > MAX_READ_CHARS;
            return sendJson(res, 200, {
              path: rel,
              title: meta.title || path.basename(rel, '.md'),
              category: meta.category || '',
              description: meta.description || '',
              content: truncated ? raw.slice(0, MAX_READ_CHARS) : raw,
              truncated,
              chars: raw.length,
            });
          }

          return sendJson(res, 404, { error: 'not found' });
        } catch (e) {
          return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      });
    },
  };
}
