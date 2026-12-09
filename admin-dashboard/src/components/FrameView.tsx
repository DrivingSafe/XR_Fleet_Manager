import type { DeviceFrame } from '../hooks/frameStore';

interface Props {
  frame: DeviceFrame;
  alt: string;
  className?: string;
}

/**
 * 시스템 구동에 최적화된 단일 렌즈(좌안 중앙 크롭) 뷰만 렌더링한다.
 */
export default function FrameView({ frame, alt, className = '' }: Props) {
  const src = frame.src;

  if (frame.singleEye) {
    return (
      <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
        <img
          src={src}
          alt={alt}
          decoding="async"
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover"
          style={{ transform: 'scale(1.32)', transformOrigin: '50% 50%' }}
        />
      </div>
    );
  }

  return (
    <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
      <img
        src={src}
        alt={alt}
        decoding="async"
        draggable={false}
        className="absolute inset-y-0 left-0 h-full w-[200%] max-w-none object-cover object-left"
        style={{ transform: 'scale(1.32)', transformOrigin: '25% 50%' }}
      />
    </div>
  );
}
