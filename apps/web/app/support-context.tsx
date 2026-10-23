'use client';
import { createContext, useContext } from 'react';
import type { SupportAuthority } from './support-authority';
export const SupportContext = createContext<SupportAuthority | undefined>(undefined);
export const useSupportAuthority = () => useContext(SupportContext);
