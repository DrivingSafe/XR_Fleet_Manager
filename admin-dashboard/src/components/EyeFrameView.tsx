import { useEffect, useRef } from 'react';

export type EyeMode = 'left' | 'right' | 'both';

interface Props {
  src: string;
  alt: string;
  eye: EyeMode;
  className?: string;
}

/**
 * Side-by-Side(양안) 또는 단안 프레임을 지정된 눈(좌안/우안/양안) 기준으로 잘라
 * 왜곡 없이 캔버스에 그린다.
 * 좌안/우안 모드에서는 Meta Quest 캐스팅처럼 렌즈 외곽 비네팅을 걷어낸 16:9 크롭 뷰로 표시한다.
 */
export default function EyeFrameView({ src, alt, eye, className = '' }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;

      let sx = 0;
      let sy = 0;
      let sw = img.width;
      let sh = img.height;

      if (eye !== 'both') {
        const eyeW = Math.floor(img.width / 2);
        const eyeX = eye === 'right' ? eyeW : 0;
        // Meta Quest 캐스팅 스타일: 단안 영역 중앙에서 외곽 비네팅을 줄인 16:9 크롭
        const isSbs = img.width >= img.height * 1.4;
        const baseW = isSbs ? eyeW : img.width;
        const baseX = isSbs ? eyeX : 0;
        sw = Math.max(1, Math.round(baseW * 0.88));
        sh = Math.min(img.height, Math.max(1, Math.round((sw * 9) / 16)));
        sx = baseX + Math.floor((baseW - sw) / 2);
        sy = Math.floor((img.height - sh) / 2);
      }
      if (sw <= 0 || sh <= 0) return;

      if (canvas.width !== sw || canvas.height !== sh) {
        canvas.width = sw;
        canvas.height = sh;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, sw, sh);
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src, eye]);

  return <canvas ref={canvasRef} aria-label={alt} className={`h-full w-full object-contain ${className}`} />;
}
