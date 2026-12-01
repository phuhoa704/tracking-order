'use client';

import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api';

export interface LocationItem {
  code: string;
  name: string;
}

export function useVnLocations(provinceCode: string, districtCode: string) {
  const [provinces, setProvinces] = useState<LocationItem[]>([]);
  const [districts, setDistricts] = useState<LocationItem[]>([]);
  const [wards, setWards] = useState<LocationItem[]>([]);

  useEffect(() => {
    apiClient
      .get<LocationItem[]>('/locations/provinces')
      .then(({ data }) => setProvinces(data))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!provinceCode) {
      setDistricts([]);
      setWards([]);
      return;
    }
    apiClient
      .get<LocationItem[]>('/locations/districts', { params: { provinceCode } })
      .then(({ data }) => setDistricts(data))
      .catch(() => {});
  }, [provinceCode]);

  useEffect(() => {
    if (!districtCode) {
      setWards([]);
      return;
    }
    apiClient
      .get<LocationItem[]>('/locations/wards', { params: { districtCode } })
      .then(({ data }) => setWards(data))
      .catch(() => {});
  }, [districtCode]);

  return { provinces, districts, wards };
}
