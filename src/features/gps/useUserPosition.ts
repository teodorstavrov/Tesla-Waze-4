// ─── GPS watcher hook ─────────────────────────────────────────────────
// Starts navigator.geolocation.watchPosition and feeds results into
// gpsStore. Returns void — callers don't need to receive position data
// directly; they subscribe to gpsStore instead.
//
// Performance notes:
//  - MIN_MOVE_METERS: skip tiny jitter updates (saves avatar redraws)
//  - MIN_SPEED_MS:    only show heading arrow when actually moving
//  - getCurrentPosition first: gives a fast initial fix before watchPosition
//    delivers its first update (which can take several seconds)

import { useEffect, useRef } from 'react'
import type { GpsPosition } from './types'
import { gpsStore } from './gpsStore'
import { haversineMeters } from '@/lib/geo'
import { logger } from '@/lib/logger'

const MIN_MOVE_METERS  = 3    // ignore updates < 3 m (GPS noise)
const MIN_SPEED_MS     = 0.8  // m/s below which heading is suppressed
// Only block a new fix if it is dramatically worse (10×) than current AND over 200 m.
// The old 50 m hard threshold caused cellular/WiFi fake-accurate fixes (20 m reported,
// 200 m actual error) to permanently block real GPS corrections on Tesla MCU3.
const ACCURACY_BLOCK_RATIO = 10   // new fix must be this many times worse to get blocked
const ACCURACY_BLOCK_MIN_M = 200  // …and also worse than this absolute threshold

const WATCH_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  timeout: 12_000,
  maximumAge: 1_000,  // was 5 000 — at 120 km/h a 5 s stale fix is 167 m off
}

export function useUserPosition(): void {
  const lastRef = useRef<GpsPosition | null>(null)

  useEffect(() => {
    if (!navigator.geolocation) {
      logger.gps.warn('Geolocation not supported')
      gpsStore.setStatus('error')
      return
    }

    gpsStore.setStatus('requesting')

    function process(raw: GeolocationPosition): void {
      const { latitude: lat, longitude: lng, heading, accuracy, speed } = raw.coords

      const pos: GpsPosition = {
        lat,
        lng,
        heading: speed != null && speed > MIN_SPEED_MS && heading != null ? heading : null,
        speedKmh: speed != null ? Math.round(speed * 3.6) : null,
        accuracy,
        timestamp: raw.timestamp,
      }

      // Block a new fix only when it is dramatically worse than current (10× AND >200 m).
      // Prevents 50–500 m cellular/WiFi fixes from replacing a good GPS fix on Tesla MCU3,
      // while still allowing GPS to correct a fake-accurate network fix (which reports
      // 20 m but is actually 100–200 m off — the old 50 m hard threshold blocked this).
      const last = lastRef.current
      if (
        last &&
        accuracy > last.accuracy * ACCURACY_BLOCK_RATIO &&
        accuracy > ACCURACY_BLOCK_MIN_M
      ) {
        logger.gps.debug('Skipping degraded fix', { accuracy, lastAccuracy: last.accuracy })
        return
      }

      // Suppress sub-noise updates to avoid unnecessary marker redraws
      if (last && haversineMeters([last.lat, last.lng], [lat, lng]) < MIN_MOVE_METERS) {
        return
      }

      lastRef.current = pos
      gpsStore.setPosition(pos)
      logger.gps.debug('Position update', { lat: lat.toFixed(5), lng: lng.toFixed(5), accuracy })
    }

    function onError(err: GeolocationPositionError): void {
      logger.gps.warn('GPS error', err.code, err.message)
      gpsStore.setStatus('error')
    }

    // Fast initial fix — maximumAge:0 forces a fresh GPS read.
    // A 30 s stale cache (old default) caused MCU2 avatars to appear
    // hundreds of metres behind the vehicle's actual position.
    navigator.geolocation.getCurrentPosition(process, () => { /* silent — watchPosition covers this */ }, {
      enableHighAccuracy: true,
      timeout: 5_000,
      maximumAge: 0,
    })

    const watchId = navigator.geolocation.watchPosition(process, onError, WATCH_OPTIONS)
    logger.gps.info('watchPosition started', watchId)

    return () => {
      navigator.geolocation.clearWatch(watchId)
      logger.gps.info('watchPosition cleared', watchId)
    }
  }, [])
}
