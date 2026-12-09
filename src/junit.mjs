/**
 * 极简 JUnit XML 解析器。
 * agent-device test 的 --json 结构随版本可能变化，JUnit 是稳定的对外契约，
 * 所以用例结果以 junit.xml 为准，stdout 里的 JSON 只作补充诊断。
 */

const ENTITIES = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&amp;': '&',
};

function decode(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/&(lt|gt|quot|apos|amp);/g, (m) => ENTITIES[m] ?? m);
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(raw))) attrs[m[1]] = decode(m[2]);
  return attrs;
}

/**
 * @returns {{cases: Array, suites: Array, totals: {tests:number, failures:number, errors:number, skipped:number, timeMs:number}|null}}
 */
export function parseJUnit(xml) {
  const cases = [];
  const suites = [];
  if (typeof xml !== 'string' || !xml.includes('<testcase')) {
    return { cases, suites, totals: null };
  }

  // <testsuite ...> 汇总属性
  const suiteRe = /<testsuite\b([^>]*)>/g;
  let sm;
  while ((sm = suiteRe.exec(xml))) {
    const a = parseAttrs(sm[1]);
    suites.push({
      name: a.name || null,
      tests: Number(a.tests ?? 0),
      failures: Number(a.failures ?? 0),
      errors: Number(a.errors ?? 0),
      skipped: Number(a.skipped ?? 0),
      timeMs: Math.round(Number(a.time ?? 0) * 1000),
    });
  }

  const tcRe = /<testcase\b([^>]*?)(\/?)>/g;
  let m;
  while ((m = tcRe.exec(xml))) {
    const selfClosing = m[2] === '/';
    const attrs = parseAttrs(m[1]);
    let inner = '';
    if (!selfClosing) {
      const end = xml.indexOf('</testcase>', tcRe.lastIndex);
      if (end === -1) break;
      inner = xml.slice(tcRe.lastIndex, end);
      tcRe.lastIndex = end + '</testcase>'.length;
    }

    let status = 'passed';
    let message = null;
    const failed = inner.match(/<(failure|error)\b([^>]*)>/);
    if (failed) {
      status = 'failed';
      const fa = parseAttrs(failed[2] || '');
      message = fa.message || fa.type || null;
      if (!message) {
        const body = inner.replace(/<[^>]+>/g, ' ').trim();
        message = body.split('\n').find((line) => line.trim()) || '断言失败';
      }
    } else if (inner.includes('<skipped')) {
      status = 'skipped';
      const sk = inner.match(/<skipped\b([^>]*)>/);
      const sa = sk ? parseAttrs(sk[1]) : {};
      message = sa.message || null;
    }

    cases.push({
      name: attrs.name || 'unnamed',
      className: attrs.classname || null,
      file: attrs.file || null,
      status,
      durationMs: Math.round(Number(attrs.time ?? 0) * 1000),
      message: message ? String(message).slice(0, 2000) : null,
    });
  }

  let totals = null;
  if (suites.length) {
    totals = suites.reduce(
      (acc, s) => ({
        tests: acc.tests + s.tests,
        failures: acc.failures + s.failures,
        errors: acc.errors + s.errors,
        skipped: acc.skipped + s.skipped,
        timeMs: acc.timeMs + s.timeMs,
      }),
      { tests: 0, failures: 0, errors: 0, skipped: 0, timeMs: 0 },
    );
  }

  return { cases, suites, totals };
}
