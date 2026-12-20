// 职责: 在在线测试结果中展示本地位图、下载按钮和需要用户点击的外部链接。
// 关联文件:
//   frontend/src/pages/playground-page.tsx
//   frontend/src/features/playground/protocol.ts
//   frontend/src/components/ui/button.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   预览只接受本地 Blob，切换结果和卸载时撤销临时 URL，不将外部地址交给图片组件。

import { useEffect, useState } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ImageResult } from './protocol';

function LocalPreview({ blob, number }: { blob: Blob; number: number }) {
  const [src, setSrc] = useState('');
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSrc(url);
    setBroken(false);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  if (broken) return <p className="text-sm text-muted-foreground">第 {number} 张图片无法解码。</p>;
  if (!src) return null;
  return (
    <figure className="flex min-w-0 flex-col gap-2">
      <img
        className="max-h-[65vh] w-full rounded-lg border bg-muted/30 object-contain"
        src={src}
        alt={'测试返回图片 ' + number}
        data-testid="playground-image-preview"
        onError={() => setBroken(true)}
      />
      <figcaption className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {blob.type.split('/')[1].toUpperCase()} · {Math.ceil(blob.size / 1024)} KiB
        </span>
        <Button asChild size="sm" variant="outline">
          <a href={src} download={'prismgate-' + number + '.' + blob.type.split('/')[1]}>
            <Download />
            保存图片
          </a>
        </Button>
      </figcaption>
    </figure>
  );
}

export function ImageResults({ images }: { images: ImageResult[] }) {
  return (
    <div className="grid min-w-0 gap-4" data-testid="playground-response-body">
      {images.map((image, i) => {
        if (image.kind === 'local') return <LocalPreview key={i} blob={image.blob} number={i + 1} />;
        if (image.kind === 'external')
          return (
            <div
              key={i}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium [overflow-wrap:anywhere]">{image.host}</p>
                <p className="text-xs text-muted-foreground">上游返回了外部图片，点击后访问该站点。</p>
              </div>
              <Button asChild variant="outline" size="sm">
                <a
                  data-testid="playground-image-external"
                  href={image.href}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  <ExternalLink />
                  打开图片
                </a>
              </Button>
            </div>
          );
        return (
          <p key={i} className="text-sm text-muted-foreground">
            第 {i + 1} 张图片无法预览。支持 PNG、JPEG、WebP 和 HTTPS 链接。
          </p>
        );
      })}
    </div>
  );
}
