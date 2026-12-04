"use client";

import React from 'react';

export interface MashBrandIconProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  size?: number | string;
  variant?: 'auto' | 'light' | 'dark';
  className?: string;
}

/**
 * Official LedgerVouch Celtic Rosette Knot Brand Icon.
 * Auto-switches between gradient (light mode) and crisp white (dark mode) via Tailwind dark variant.
 */
export function MashBrandIcon({
  size = 16,
  variant = 'auto',
  className = '',
  alt = 'LedgerVouch Brand Mark',
  ...props
}: MashBrandIconProps) {
  const pixelSize = typeof size === 'number' ? `${size}px` : size;
  const numSize = typeof size === 'number' ? size : undefined;
  const sharedStyle = { width: pixelSize, height: pixelSize, objectFit: 'contain' as const };

  if (variant === 'light' || variant === 'dark') {
    return (
      <img
        src={variant === 'dark' ? '/brand-logo-white.svg' : '/brand-logo.svg'}
        alt={alt}
        width={numSize}
        height={numSize}
        style={sharedStyle}
        className={`shrink-0 select-none ${className}`}
        draggable={false}
        decoding="async"
        {...props}
      />
    );
  }

  return (
    <>
      <img
        src="/brand-logo.svg"
        alt={alt}
        width={numSize}
        height={numSize}
        style={sharedStyle}
        className={`block dark:hidden shrink-0 select-none ${className}`}
        draggable={false}
        decoding="async"
        {...props}
      />
      <img
        src="/brand-logo-white.svg"
        alt={alt}
        width={numSize}
        height={numSize}
        style={sharedStyle}
        className={`hidden dark:block shrink-0 select-none ${className}`}
        draggable={false}
        decoding="async"
        {...props}
      />
    </>
  );
}

export default MashBrandIcon;
