import React, { useState } from 'react';

interface GiftThumbnailProps {
  src?: string | null;
  alt: string;
  size?: number;
}

/**
 * Renders a gift thumbnail with lazy loading and gracefully hides broken images
 * if ephemeral storage restarts before re-upload.
 */
export const GiftThumbnail: React.FC<GiftThumbnailProps> = ({ src, alt, size = 22 }) => {
  const [hidden, setHidden] = useState(false);
  if (!src || hidden) return null;

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onError={() => setHidden(true)}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        objectFit: 'cover',
        borderRadius: '5px',
        border: '1px solid #e5e7eb',
        flexShrink: 0,
      }}
    />
  );
};
