import type { DeviceFrame } from '../hooks/frameStore';

interface Props {
  frame: DeviceFrame;
  alt: string;
  className?: string;
}

export default function FrameView({ frame, alt, className = '' }: Props) {
  return (
    <img
      src={`data:${frame.mimeType ?? 'image/jpeg'};base64,${frame.data}`}
      alt={alt}
      className={`h-full w-full object-contain ${className}`}
    />
  );
}
