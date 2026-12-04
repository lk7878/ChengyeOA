import { useEffect, useRef, useState } from 'react';
import { Alert, Pagination, Segmented, Space, Spin } from 'antd';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { pdfDisplayWidth, type Fit } from './pdf-layout';
import './file-preview.css';

GlobalWorkerOptions.workerSrc = workerUrl;
const assetRoot = new URL(import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : import.meta.env.BASE_URL + 'pdf-assets/', window.location.href).href;

function Page({ pdf, number, name, fit }: { pdf: PDFDocumentProxy; number: number; name: string; fit: Fit }) {
  const scrollArea = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [available, setAvailable] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const node = scrollArea.current;
    if (!node) return;
    const measure = () => setAvailable({
      width: Math.max(1, node.clientWidth - 16),
      height: Math.max(1, node.clientHeight - 16),
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let active = true;
    let render: RenderTask | undefined;
    void pdf.getPage(number).then(async page => {
      const node = canvas.current;
      if (!active || !node) return;
      const natural = page.getViewport({ scale: 1 });
      setSize({ width: natural.width, height: natural.height });
      const scale = Math.min(2, 3200 / Math.max(natural.width, natural.height), Math.sqrt(8_000_000 / (natural.width * natural.height)));
      const viewport = page.getViewport({ scale });
      node.width = Math.ceil(viewport.width);
      node.height = Math.ceil(viewport.height);
      render = page.render({ canvas: node, viewport });
      await render.promise;
      if (active) setStatus('ready');
    }).catch(() => { if (active) setStatus('failed'); });
    return () => { active = false; render?.cancel(); };
  }, [pdf, number]);
  return <div className="oa-pdf-scroll" ref={scrollArea} role="region" aria-label="文档页面，可滚动" tabIndex={0}>
    {status === 'loading' && <Spin aria-label="正在绘制页面" />}
    {status === 'failed' && <Alert type="warning" title="此页无法显示，可下载原件查看。" />}
    <canvas ref={canvas} aria-label={`${name} · 第 ${number} 页`}
      style={{ display: status === 'ready' ? 'block' : 'none', width: size ? pdfDisplayWidth(size, available, fit) : undefined }} />
  </div>;
}

export default function PdfPages({ bytes, name }: { bytes: Blob; name: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [number, setNumber] = useState(1);
  const [fit, setFit] = useState<Fit>('page');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let task: ReturnType<typeof getDocument> | undefined;
    void bytes.arrayBuffer().then(async buffer => {
      if (!active) return;
      task = getDocument({ data: buffer, isEvalSupported: false, cMapUrl: assetRoot + 'cmaps/', cMapPacked: true,
        standardFontDataUrl: assetRoot + 'standard_fonts/', wasmUrl: assetRoot + 'wasm/' });
      const document = await task.promise;
      if (active) setPdf(document);
    }).catch(reason => {
      if (active) setError(reason?.name === 'PasswordException' ? '此文件受密码保护，请下载原件后打开。' : '文件无法解析，请下载原件查看。');
    });
    return () => { active = false; void task?.destroy(); };
  }, [bytes]);
  if (error) return <Alert type="warning" title={error} />;
  if (!pdf) return <Spin aria-label="正在加载文档" />;
  return <>
    <Space wrap className="oa-file-toolbar">
      <span>共 {pdf.numPages} 页</span>
      {pdf.numPages > 1 && <Pagination simple current={number} total={pdf.numPages} pageSize={1} showSizeChanger={false} onChange={setNumber} />}
      <Segmented aria-label="页面缩放方式" value={fit} onChange={setFit} options={[
        { label: '整页', value: 'page' }, { label: '适应宽度', value: 'width' }, { label: '原始大小', value: 'actual' },
      ]} />
    </Space>
    <Page key={number} pdf={pdf} number={number} name={name} fit={fit} />
  </>;
}
