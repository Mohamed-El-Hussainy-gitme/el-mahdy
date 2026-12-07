'use client';

import React, { useState } from 'react';

interface QuantityInputProps {
  value: number;
  onChange: (nextQty: number) => void;
  min?: number;
  minPositive?: number;
  max?: number;
  className?: string;
  ariaLabel?: string;
  title?: string;
}

function normalizeDigits(raw: string): string {
  return raw
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\D/g, '');
}

/**
 * Editable wholesale quantity input supporting fast keyboard entry (e.g. 1000+),
 * Arabic/Persian numeral normalization, empty-field editing while focused, and
 * min/max clamping on commit.
 */
export function QuantityInput({
  value,
  onChange,
  min = 1,
  minPositive,
  max,
  className = '',
  ariaLabel = 'الكمية',
  title = 'اكتب الكمية مباشرة',
}: QuantityInputProps) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(String(value));

  const displayValue = focused ? draft : String(value);

  const commitDraft = (rawDraft: string) => {
    const parsed = parseInt(rawDraft, 10);
    let finalVal = isNaN(parsed) ? min : parsed;
    if (finalVal > 0 && minPositive !== undefined && finalVal < minPositive) {
      finalVal = minPositive;
    }
    if (finalVal < min) {
      finalVal = min;
    }
    if (max !== undefined) {
      finalVal = Math.min(max, finalVal);
    }
    setDraft(String(finalVal));
    onChange(finalVal);
  };

  return (
    <input
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      dir="ltr"
      aria-label={ariaLabel}
      title={title}
      value={displayValue}
      onFocus={(e) => {
        setFocused(true);
        setDraft(String(value));
        const input = e.currentTarget;
        setTimeout(() => input.select(), 0);
      }}
      onChange={(e) => {
        const digits = normalizeDigits(e.target.value);
        setDraft(digits);
        if (digits === '') return;

        let parsed = parseInt(digits, 10);
        if (isNaN(parsed)) return;

        if (max !== undefined && parsed > max) {
          parsed = max;
          setDraft(String(max));
        }

        const effectiveMin = minPositive ?? min;
        if (parsed === 0 && min === 0) {
          onChange(0);
        } else if (parsed >= min && parsed >= effectiveMin) {
          onChange(parsed);
        }
      }}
      onBlur={() => {
        setFocused(false);
        commitDraft(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        }
      }}
      className={className}
    />
  );
}
