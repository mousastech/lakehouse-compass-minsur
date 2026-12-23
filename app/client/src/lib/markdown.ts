import { marked } from 'marked';
import DOMPurify from 'dompurify';

// Citation ids the agent emits in brackets: [SEC-014], [GEN-COST-001], [CO-ATTR-01], [F-1001],
// [GEN-READY-METADATA]. Rendered as chips that open the Findings screen.
const CITE = /\[((?:[A-Z]{2,6}-)+(?:[A-Z]{2,12}|\d{1,4})(?:-\d{1,20})?|F-\d+)\]/g;

let hooked = false;
function ensureHooks() {
  if (hooked) return;
  hooked = true;
  // External links open in a new tab, safely.
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('href') && !node.hasAttribute('data-cite')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

/** Agent markdown → sanitized HTML (headings, bold, lists, tables, code, links),
 * with [RULE-ID] citations turned into clickable chips. Partial markdown while
 * streaming renders fine — marked is tolerant of unclosed constructs. */
export function renderAnswer(md: string): string {
  ensureHooks();
  const withCites = md.replace(CITE, (_m, id: string) => `<a class="cite" data-cite="${id}" href="#">${id}</a>`);
  const html = marked.parse(withCites, { gfm: true, breaks: true, async: false }) as string;
  return DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'data-cite'] });
}
