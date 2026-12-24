import { Suspense } from 'react';
import HomeClient from '@/components/HomeClient';
import HomeSkeleton from '@/components/HomeSkeleton';
import { getHomeMenuData } from '@/lib/homeMenu';
import { getCachedRestoCoordinatesFromDb } from '@/lib/restoLocation';
import { getCachedDeliveryFeeConfig } from '@/lib/deliveryFeeConfig';

export const dynamic = 'force-dynamic';

async function HomeData() {
  const [initial, restoCoords, feeConfig] = await Promise.all([
    getHomeMenuData(),
    getCachedRestoCoordinatesFromDb().catch(() => null),
    getCachedDeliveryFeeConfig().catch(() => null),
  ]);
  return <HomeClient initial={initial} restoCoords={restoCoords} feeConfig={feeConfig} />;
}

export default function Page() {
  return (
    <Suspense fallback={<HomeSkeleton />}>
      <HomeData />
    </Suspense>
  );
}
