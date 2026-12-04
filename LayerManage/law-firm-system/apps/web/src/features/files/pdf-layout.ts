export type Fit = 'page' | 'width' | 'actual';

export function pdfDisplayWidth(page: { width: number; height: number }, available: { width: number; height: number }, fit: Fit) {
  if (fit === 'actual') return page.width * 96 / 72;
  if (fit === 'width') return available.width;
  return Math.min(available.width, available.height * page.width / page.height);
}
