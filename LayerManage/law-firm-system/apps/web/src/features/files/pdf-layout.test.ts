import { expect, test } from 'vitest';
import { pdfDisplayWidth } from './pdf-layout';

test('PDF pages fit their actual orientation in a shared viewport', () => {
  const viewport = { width: 1000, height: 600 };
  const portrait = { width: 600, height: 800 };
  const landscape = { width: 800, height: 600 };
  expect(pdfDisplayWidth(portrait, viewport, 'page')).toBe(450);
  expect(pdfDisplayWidth(landscape, viewport, 'page')).toBe(800);
  expect(pdfDisplayWidth(landscape, { width: 380, height: 650 }, 'page')).toBe(380);
  expect(pdfDisplayWidth(portrait, viewport, 'width')).toBe(1000);
  expect(pdfDisplayWidth(portrait, viewport, 'actual')).toBe(800);
});
