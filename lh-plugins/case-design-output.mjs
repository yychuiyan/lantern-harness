import JSZip from 'jszip';

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const unique = (items) => [...new Set(items.filter(Boolean))];

function flattenOutline(items) {
  return (items || []).flatMap((item) => [item, ...flattenOutline(item?.children)]);
}

function normalizedHeader(value) {
  return String(value || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s*＊・·:：]/g, '')
    .toLowerCase();
}

function findHeader(headers, predicates) {
  return headers.find((header) => {
    const value = normalizedHeader(header);
    return predicates.some((predicate) => predicate(value));
  });
}

function idsIn(value, prefix) {
  const pattern = new RegExp(`\\b${prefix}-[A-Za-z0-9_-]+\\b`, 'gi');
  return unique(
    [...String(value || '').matchAll(pattern)].map((match) =>
      prefix === 'RO' ? match[0].replace(/^ro-/i, 'RO-') : match[0].toUpperCase(),
    ),
  );
}

function naturalIdCompare(left, right) {
  return String(left || '').localeCompare(String(right || ''), 'zh-CN', {
    numeric: true,
    sensitivity: 'base',
  });
}

/** 模板缺少“引用需求点”时补齐，保证需求编号与来源追踪分开。 */
export function ensureCitationHeader(headers) {
  const next = unique((headers || []).map((header) => String(header || '').trim()).filter(Boolean));
  const found = findHeader(next, [
    (value) => value === '引用需求点',
    (value) => value === '需求点',
    (value) => value === '关联需求点',
    (value) => value === 'reqcite',
    (value) => value === 'reqpoint',
  ]);
  return found ? next : [...next, '引用需求点'];
}

function xqCode(item) {
  return (
    `${item?.quote || ''} ${item?.body || ''} ${item?.title || ''}`.match(
      /\bXQ-[A-Za-z0-9-]+\b/,
    )?.[0] || ''
  );
}

function citation(item) {
  if (!item) return '';
  const label = text(item.title) || text(item.quote);
  return label ? `${item.id} ${label.replace(/\s+/g, ' ')}` : item.id;
}

function requirementHierarchy(tree) {
  const byCode = new Map();
  const stack = [];
  for (const item of tree || []) {
    const depth = Number(item?.depth);
    const title = text(item?.title);
    if (!Number.isInteger(depth) || !title) continue;
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    const code = title.match(/\bXQ-[A-Za-z0-9-]+\b/)?.[0];
    if (code) {
      byCode.set(code.toUpperCase(), {
        system: stack.find((ancestor) => ancestor.depth === 1)?.title || '',
        feature: stack.find((ancestor) => ancestor.depth === 2)?.title || '',
      });
    }
    stack.push({ depth, title });
  }
  return byCode;
}

/**
 * 将模型输出统一到 Lantern 技能口径：
 * - “需求编号”填写需求文档根需求 XQ；
 * - “引用需求点”单独保存真实 RO + TP；
 * - 按需求条目顺序、条目内测试点顺序稳定排序；
 * - 用例编号重新连续编号。
 */
export function normalizeGeneratedCaseRows(rows, headers, analysis, tree = []) {
  const nextHeaders = ensureCitationHeader(headers);
  if (!analysis || !Array.isArray(rows) || !rows.length) {
    return { headers: nextHeaders, rows: Array.isArray(rows) ? rows : [] };
  }

  const outline = flattenOutline(analysis.outline);
  const byId = new Map(outline.map((item) => [item.id, item]));
  const outlineRank = new Map(outline.map((item, index) => [item.id, index]));
  const testPoints = analysis.testPoints?.points || [];
  const testPointRank = new Map(testPoints.map((item, index) => [item.id, index]));
  const stories = new Map((analysis.stories || []).map((item) => [item.id, item]));
  const pointStories = new Map(testPoints.map((item) => [item.id, item.storyId]));
  const requirementHeader = findHeader(nextHeaders, [
    (value) => value === '需求编号',
    (value) => value === '关联需求',
    (value) => value === '需求id',
    (value) => value === '需求',
  ]);
  const citationHeader = findHeader(nextHeaders, [
    (value) => value === '引用需求点',
    (value) => value === '需求点',
    (value) => value === '关联需求点',
    (value) => value === 'reqcite',
    (value) => value === 'reqpoint',
  ]);
  const numberHeader = findHeader(nextHeaders, [
    (value) => value === '用例编号',
    (value) => value === '测试用例编号',
    (value) => value === '用例id',
    (value) => value === 'no',
  ]);
  const titleHeader = findHeader(nextHeaders, [
    (value) => value === '用例标题',
    (value) => value === '用例名称',
    (value) => value === '标题',
    (value) => value === 'title',
  ]);
  const moduleHeader = findHeader(nextHeaders, [
    (value) => value === '模块',
    (value) => value === '测试项目',
    (value) => value === '大模块',
    (value) => value === '所属模块',
  ]);
  const submoduleHeader = findHeader(nextHeaders, [
    (value) => value === '子模块',
    (value) => value === '小模块',
    (value) => value === '测试分项目',
    (value) => value === '二级模块',
  ]);
  const hierarchy = requirementHierarchy(tree);

  const rootOf = (id) => {
    let item = byId.get(id);
    const seen = new Set();
    while (item?.parentId && byId.has(item.parentId) && !seen.has(item.id)) {
      seen.add(item.id);
      item = byId.get(item.parentId);
    }
    return item;
  };

  const decorated = rows.map((row, index) => {
    const source = {
      ...Object.fromEntries(
        nextHeaders.map((header) => [header, row?.[header] == null ? '' : String(row[header])]),
      ),
    };
    const requirementText = requirementHeader ? source[requirementHeader] : '';
    const citationText = citationHeader ? source[citationHeader] : '';
    const titleText = titleHeader ? source[titleHeader] : '';
    const combined = [requirementText, citationText, titleText].join(' ');
    const usIds = idsIn(combined, 'US');
    const directRoIds = idsIn(combined, 'RO');
    const tpIds = idsIn(combined, 'TP');
    const inferredRoIds = unique(
      usIds.flatMap((id) => stories.get(id)?.sourceRefs || stories.get(id)?.source_refs || []),
    );
    const roIds = directRoIds.length ? directRoIds : inferredRoIds;
    const inferredStories = unique([
      ...usIds,
      ...roIds.flatMap((id) =>
        (analysis.stories || [])
          .filter((story) => (story.sourceRefs || []).includes(id))
          .map((story) => story.id),
      ),
      ...tpIds.map((id) => pointStories.get(id)).filter(Boolean),
    ]);
    const roots = unique(roIds.map((id) => rootOf(id)?.id).filter(Boolean));
    const requirementRoot = roots
      .map((id) => byId.get(id))
      .filter(Boolean)
      .sort(
        (left, right) =>
          (outlineRank.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (outlineRank.get(right.id) ?? Number.MAX_SAFE_INTEGER),
      )[0];
    const requirementCode = xqCode(requirementRoot);
    const roRank = roIds.length
      ? Math.min(
          ...roIds.map((id) => {
            const root = rootOf(id);
            return outlineRank.get(root?.id) ?? Number.MAX_SAFE_INTEGER;
          }),
        )
      : Math.min(
          ...inferredStories.flatMap((storyId) =>
            (stories.get(storyId)?.sourceRefs || []).map((id) => {
              const root = rootOf(id);
              return outlineRank.get(root?.id) ?? Number.MAX_SAFE_INTEGER;
            }),
          ),
          Number.MAX_SAFE_INTEGER,
        );
    const tpRank = tpIds.length
      ? Math.min(...tpIds.map((id) => testPointRank.get(id) ?? Number.MAX_SAFE_INTEGER))
      : Number.MAX_SAFE_INTEGER;
    const citeParts = [
      ...roIds.map((id) => citation(byId.get(id)) || id),
      ...tpIds.sort(naturalIdCompare),
    ];

    if (requirementHeader) source[requirementHeader] = requirementCode || '无';
    const moduleInfo = requirementCode ? hierarchy.get(requirementCode.toUpperCase()) : null;
    if (moduleHeader && moduleInfo?.system) source[moduleHeader] = moduleInfo.system;
    if (submoduleHeader && moduleInfo?.feature) source[submoduleHeader] = moduleInfo.feature;
    if (citationHeader) source[citationHeader] = citeParts.join('；');
    return {
      row: source,
      index,
      roRank,
      tpRank,
      tpId: [...tpIds].sort(naturalIdCompare)[0] || '',
    };
  });

  decorated.sort((left, right) => {
    if (left.roRank !== right.roRank) return left.roRank - right.roRank;
    if (left.tpRank !== right.tpRank) return left.tpRank - right.tpRank;
    if (left.tpId !== right.tpId) return naturalIdCompare(left.tpId, right.tpId);
    return left.index - right.index;
  });

  const normalizedRows = decorated.map(({ row }, index) => {
    if (numberHeader) row[numberHeader] = String(index + 1);
    return row;
  });
  return { headers: nextHeaders, rows: normalizedRows };
}

const CASE_SHEET_DROPDOWNS = {
  实际结果: ['P', 'F'],
  优先级: ['P0', 'P1', 'P2', 'P3'],
  用例状态: ['待验证', '通过', '不通过', '阻塞', '跳过'],
};

function colLetter(index) {
  let value = index;
  let result = '';
  while (value >= 0) {
    result = String.fromCharCode((value % 26) + 65) + result;
    value = Math.floor(value / 26) - 1;
  }
  return result;
}

function dataValidationsXml(headers) {
  const items = headers.flatMap((header, index) => {
    const options = CASE_SHEET_DROPDOWNS[header];
    if (!options?.length) return [];
    const column = colLetter(index);
    return [
      `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="${column}2:${column}1048576"><formula1>"${options.join(',')}"</formula1></dataValidation>`,
    ];
  });
  return items.length
    ? `<dataValidations count="${items.length}">${items.join('')}</dataValidations>`
    : '';
}

function freezeHeaderRow(sheet) {
  const pane =
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>';
  if (/<pane\b[^>]*state="frozen"/.test(sheet)) return sheet;
  const selfClosing = sheet.match(/<sheetView\b([^>]*)\/>/);
  if (selfClosing)
    return sheet.replace(selfClosing[0], `<sheetView${selfClosing[1]}>${pane}</sheetView>`);
  const sheetView = sheet.match(/<sheetView\b([^>]*)>([\s\S]*?)<\/sheetView>/);
  if (!sheetView) return sheet;
  const attrs = sheetView[1];
  const body = sheetView[2].replace(/<pane\b[^>]*\/>/g, '').replace(/<selection\b[^>]*\/>/g, '');
  return sheet.replace(sheetView[0], `<sheetView${attrs}>${pane}${body}</sheetView>`);
}

/**
 * SheetJS 写出的 workbook 没有换行和下拉样式；保存后补同模板体验。
 * 按最终列宽和可见单元格内容计算数据行高，不依赖客户端打开时重新排版。
 */
export async function polishCaseWorkbook(buffer, headers) {
  const XLSX = await import('xlsx');
  const sourceBook = XLSX.read(buffer, { type: 'buffer', cellStyles: true });
  const zip = await JSZip.loadAsync(buffer);
  const stylesFile = zip.file('xl/styles.xml');
  let wrapXf = 1;
  let headerXf = 1;
  let bodyFontSize = 12;
  if (stylesFile) {
    let styles = await stylesFile.async('string');
    bodyFontSize = Number(styles.match(/<font\b[^>]*>[\s\S]*?<sz\b[^>]*val="([\d.]+)"/)?.[1]) || 12;
    styles = styles
      .replace(/<fonts([^>]*)count="(\d+)"/, (_, attrs, count) => {
        return `<fonts${attrs}count="${Number(count) + 1}"`;
      })
      .replace(
        '</fonts>',
        '<font><b/><sz val="11"/><color theme="1"/><name val="Microsoft YaHei"/></font></fonts>',
      );
    const fontCount = Number(styles.match(/<fonts[^>]*count="(\d+)"/)?.[1] ?? 2);
    const previousXfCount = Number(styles.match(/<cellXfs[^>]*count="(\d+)"/)?.[1] ?? 1);
    wrapXf = previousXfCount;
    headerXf = previousXfCount + 1;
    styles = styles
      .replace(
        /<cellXfs([^>]*)count="(\d+)"/,
        (_, attrs) => `<cellXfs${attrs}count="${previousXfCount + 2}"`,
      )
      .replace(
        '</cellXfs>',
        `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf><xf numFmtId="0" fontId="${fontCount - 1}" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs>`,
      );
    zip.file('xl/styles.xml', styles);
  }

  const validations = dataValidationsXml(headers);
  const sheetPaths = Object.keys(zip.files).filter((name) =>
    /^xl\/worksheets\/sheet\d+\.xml$/.test(name),
  );
  for (const [sheetIndex, sheetPath] of sheetPaths.entries()) {
    const sheetFile = zip.file(sheetPath);
    if (!sheetFile) continue;
    let sheet = await sheetFile.async('string');
    sheet = freezeHeaderRow(sheet);
    // 追溯列供覆盖校验和内部关联使用，业务表格默认不展示技术编号。
    const traceColumns = headers.flatMap((header, i) =>
      /^(引用需求点|关联需求点|reqcite)$/i.test(String(header).trim()) ? [i + 1] : [],
    );
    const submoduleColumns = headers.flatMap((header, i) =>
      /^(子模块|测试分项目)$/.test(String(header).trim()) ? [i + 1] : [],
    );
    const remarkColumns = headers.flatMap((header, i) =>
      /^备注$/.test(String(header).trim()) ? [i + 1] : [],
    );
    const sizedColumns = [
      ...new Set([...traceColumns, ...submoduleColumns, ...remarkColumns]),
    ].sort((a, b) => a - b);
    if (sizedColumns.length) {
      if (sheet.includes('<cols>')) {
        sheet = sheet.replace(/<col\b([^>]*?)\/>/g, (original, attrs) => {
          const min = Number(/\bmin="(\d+)"/.exec(attrs)?.[1]);
          const max = Number(/\bmax="(\d+)"/.exec(attrs)?.[1]);
          const targets = sizedColumns.filter((col) => col >= min && col <= max);
          if (!targets.length) return original;
          const rest = attrs.replace(/\s(?:min|max)="[^"]*"/g, '');
          const parts = [];
          let start = min;
          for (const col of targets) {
            if (start < col) parts.push(`<col min="${start}" max="${col - 1}"${rest}/>`);
            let special = rest;
            if (submoduleColumns.includes(col) || remarkColumns.includes(col)) {
              special =
                special.replace(/\s(?:width|customWidth)="[^"]*"/g, '') +
                ` width="${submoduleColumns.includes(col) ? 56 : 48}" customWidth="1"`;
            }
            if (traceColumns.includes(col)) {
              special = special.replace(/\s+hidden="[^"]*"/g, '') + ' hidden="1"';
            }
            parts.push(`<col min="${col}" max="${col}"${special}/>`);
            start = col + 1;
          }
          if (start <= max) parts.push(`<col min="${start}" max="${max}"${rest}/>`);
          return parts.join('');
        });
      } else {
        const cols = sizedColumns
          .map(
            (col) =>
              `<col min="${col}" max="${col}"${submoduleColumns.includes(col) ? ' width="56" customWidth="1"' : remarkColumns.includes(col) ? ' width="48" customWidth="1"' : ''}${traceColumns.includes(col) ? ' hidden="1"' : ''}/>`,
          )
          .join('');
        sheet = sheet.replace('<sheetData', `<cols>${cols}</cols><sheetData`);
      }
    }
    const sourceSheet = sourceBook.Sheets[sourceBook.SheetNames[sheetIndex]];
    const columnLayout = new Map();
    for (const match of sheet.matchAll(/<col\b([^>]*?)\/>/g)) {
      const attrs = match[1];
      const min = Number(/\bmin="(\d+)"/.exec(attrs)?.[1]);
      const max = Number(/\bmax="(\d+)"/.exec(attrs)?.[1]);
      const width = Number(/\bwidth="([\d.]+)"/.exec(attrs)?.[1]) || 12;
      const hidden = /\bhidden="1"/.test(attrs);
      for (let col = min; col <= max; col++) columnLayout.set(col, { width, hidden });
    }
    sheet = sheet.replace(/<c\b([^>]*)>/g, (full, attrs) => {
      const row = Number(/\br="([A-Z]+)(\d+)"/.exec(attrs)?.[2] || 0);
      if (row === 1) {
        const next = /\bs="\d+"/.test(attrs)
          ? attrs.replace(/\bs="\d+"/, `s="${headerXf}"`)
          : ` s="${headerXf}"${attrs}`;
        return `<c${next}>`;
      }
      if (!/\bt="str"/.test(attrs)) return full;
      const next = /\bs="\d+"/.test(attrs) ? attrs : ` s="${wrapXf}"${attrs}`;
      return `<c${next}>`;
    });
    sheet = sheet.replace(/<row r="(\d+)"([^>]*)>/g, (_full, row, attrs) => {
      const clean = attrs.replace(/\s(?:ht|customHeight)="[^"]*"/g, '');
      if (Number(row) === 1) return `<row r="${row}" ht="30" customHeight="1"${clean}>`;
      let lines = 1;
      for (let col = 1; col <= headers.length; col++) {
        const layout = columnLayout.get(col) || { width: 12, hidden: false };
        if (layout.hidden) continue;
        const cell = sourceSheet?.[`${XLSX.utils.encode_col(col - 1)}${row}`];
        const value = String(cell?.w ?? cell?.v ?? '');
        // 列宽按默认英文字宽计；中日韩字符占约一个字号，保留换行和单元格边距。
        const available = Math.max(bodyFontSize, (layout.width * 7 - 10) * 0.75 * 0.9);
        const wrapped = value.split(/\r?\n/).reduce((total, line) => {
          const size = [...line].reduce(
            (sum, char) =>
              sum +
              bodyFontSize * (/[\u2e80-\uffff]/u.test(char) ? 1 : /[MW@]/.test(char) ? 0.9 : 0.55),
            0,
          );
          return total + Math.max(1, Math.ceil(size / available));
        }, 0);
        lines = Math.max(lines, wrapped);
      }
      const height = Math.min(409, Math.ceil(lines * bodyFontSize * 1.35 + 6));
      return `<row r="${row}" ht="${height}" customHeight="1"${clean}>`;
    });
    if (validations && !sheet.includes('<dataValidations')) {
      if (sheet.includes('<ignoredErrors')) {
        sheet = sheet.replace('<ignoredErrors', `${validations}<ignoredErrors`);
      } else {
        sheet = sheet.replace('</sheetData>', `</sheetData>${validations}`);
      }
    }
    zip.file(sheetPath, sheet);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
