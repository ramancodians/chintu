import { useState } from 'react';
import { ImageIcon } from 'lucide-react';

interface BrandMarkProps {
  size?: number;
  className?: string;
}

export default function BrandMark({ size = 56, className = '' }: BrandMarkProps) {
  const [error, setError] = useState(false);

  if (error) {
    return (
      <div
        className={`inline-flex items-center justify-center rounded-2xl bg-brand-gradient ${className}`}
        style={{ width: size, height: size }}
      >
        <ImageIcon size={Math.round(size * 0.5)} className="text-white" />
      </div>
    );
  }

  return (
    <img
      src="/logo.png"
      alt="D10 Lite logo"
      className={`inline-block select-none ${className}`}
      width={size}
      height={size}
      draggable={false}
      onError={() => setError(true)}
    />
  );
}
