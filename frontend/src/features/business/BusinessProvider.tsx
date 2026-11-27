import { useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/contexts/AuthContext';
import { businessApi } from './api';
import { BusinessContext, buildBusinessState } from './context';

export const BUSINESS_PROFILE_KEY = ['business', 'profile'] as const;

/** Loads GET /api/business/profile for the signed-in user and exposes it via useBusiness(). */
export function BusinessProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: [...BUSINESS_PROFILE_KEY, user?.id ?? null],
    queryFn: businessApi.profile,
    enabled: !!user,
    staleTime: 30_000,
    retry: 1,
  });

  const value = useMemo(
    () =>
      buildBusinessState(query.data ?? null, !!user && query.isPending, async () => {
        await queryClient.invalidateQueries({ queryKey: BUSINESS_PROFILE_KEY });
      }),
    [query.data, query.isPending, user, queryClient],
  );

  return <BusinessContext.Provider value={value}>{children}</BusinessContext.Provider>;
}
