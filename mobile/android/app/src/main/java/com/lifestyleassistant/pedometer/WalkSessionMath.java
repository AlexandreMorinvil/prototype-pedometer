package com.lifestyleassistant.pedometer;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;

/**
 * Pure Java geospatial and walk-session math module (zero Android imports, JVM-testable).
 * Core formulas match {@code public/shared/pedometer-geo.js} bit-for-bit:
 * - Haversine distance (WGS84 mean radius 6,371,000 m)
 * - Douglas-Peucker perpendicular-distance route simplification
 * - Standard Google Encoded Polyline Algorithm (Precision 5)
 * - Axis-aligned bounding box JSON
 * - Exact interpolated km/mi split calculator JSON
 * - Hysteresis-deadband elevation gain calculator
 * - Compact delta-encoded track JSON serializer
 */
public final class WalkSessionMath {

    public static final double EARTH_RADIUS_M = 6_371_000.0;
    public static final double DEG_TO_RAD = Math.PI / 180.0;
    public static final double METERS_PER_DEG_LAT = DEG_TO_RAD * EARTH_RADIUS_M;
    public static final double DEFAULT_SPLIT_METERS = 1_000.0;
    public static final double MILE_METERS = 1_609.344;
    public static final double DEFAULT_ELEVATION_DEADBAND_M = 3.0;
    public static final double DEFAULT_SIMPLIFY_EPSILON_M = 2.5;
    public static final int DEFAULT_POLYLINE_PRECISION = 5;

    private WalkSessionMath() {
    }

    /** Normalized GPS + step point matching {@code pedometer-geo.js}. */
    public static final class Point {
        public final long tsMs;
        public final double lat;
        public final double lon;
        public final Double altM;
        public final float accuracyM;
        public final float speedMps;
        public final int cumSteps;
        public final boolean segmentBreak;

        public Point(double lat, double lon) {
            this(0L, lat, lon, null, 0f, 0f, 0, false);
        }

        public Point(
                long tsMs,
                double lat,
                double lon,
                Double altM,
                float accuracyM,
                float speedMps,
                int cumSteps,
                boolean segmentBreak
        ) {
            this.tsMs = tsMs;
            this.lat = lat;
            this.lon = lon;
            this.altM = (altM != null && !Double.isNaN(altM) && !Double.isInfinite(altM)) ? altM : null;
            this.accuracyM = accuracyM;
            this.speedMps = speedMps;
            this.cumSteps = Math.max(0, cumSteps);
            this.segmentBreak = segmentBreak;
        }
    }

    /** Axis-aligned geographic bounding box. */
    public static final class BoundingBox {
        public final double minLat;
        public final double maxLat;
        public final double minLon;
        public final double maxLon;

        public BoundingBox(double minLat, double maxLat, double minLon, double maxLon) {
            this.minLat = minLat;
            this.maxLat = maxLat;
            this.minLon = minLon;
            this.maxLon = maxLon;
        }

        public String toJson() {
            return String.format(
                    Locale.US,
                    "{\"minLat\":%.6f,\"maxLat\":%.6f,\"minLon\":%.6f,\"maxLon\":%.6f}",
                    minLat, maxLat, minLon, maxLon
            );
        }
    }

    /** Interpolated distance split (e.g. per 1 km or 1 mi). */
    public static final class Split {
        public final int splitIndex;
        public final double distanceM;
        public final long durationMs;
        public final int steps;
        public final double cadenceSpm;
        public final double paceSecPerUnit;
        public final double lat;
        public final double lon;
        public final boolean partial;

        public Split(
                int splitIndex,
                double distanceM,
                long durationMs,
                int steps,
                double cadenceSpm,
                double paceSecPerUnit,
                double lat,
                double lon,
                boolean partial
        ) {
            this.splitIndex = splitIndex;
            this.distanceM = distanceM;
            this.durationMs = durationMs;
            this.steps = steps;
            this.cadenceSpm = cadenceSpm;
            this.paceSecPerUnit = paceSecPerUnit;
            this.lat = lat;
            this.lon = lon;
            this.partial = partial;
        }

        public String toJson() {
            StringBuilder sb = new StringBuilder(160);
            sb.append("{\"splitIndex\":").append(splitIndex)
                    .append(",\"distanceM\":").append(formatDoubleTrim(distanceM))
                    .append(",\"durationMs\":").append(durationMs)
                    .append(",\"steps\":").append(steps)
                    .append(",\"cadenceSpm\":").append(formatDoubleTrim(cadenceSpm))
                    .append(",\"paceSecPerUnit\":").append(formatDoubleTrim(paceSecPerUnit))
                    .append(",\"lat\":").append(String.format(Locale.US, "%.6f", lat))
                    .append(",\"lon\":").append(String.format(Locale.US, "%.6f", lon));
            if (partial) {
                sb.append(",\"partial\":true");
            }
            sb.append('}');
            return sb.toString();
        }
    }

    public static boolean isValidCoord(double lat, double lon) {
        return !Double.isNaN(lat) && !Double.isInfinite(lat)
                && !Double.isNaN(lon) && !Double.isInfinite(lon)
                && lat >= -90.0 && lat <= 90.0
                && lon >= -180.0 && lon <= 180.0;
    }

    public static boolean isValidPoint(Point p) {
        return p != null && isValidCoord(p.lat, p.lon);
    }

    /**
     * Great-circle distance in meters using the Haversine formula (WGS84 mean radius 6,371,000 m).
     */
    public static double haversineMeters(double lat1, double lon1, double lat2, double lon2) {
        if (!isValidCoord(lat1, lon1) || !isValidCoord(lat2, lon2)) {
            return 0.0;
        }
        double dLat = (lat2 - lat1) * DEG_TO_RAD;
        double dLon = (lon2 - lon1) * DEG_TO_RAD;
        double sinDLat = Math.sin(dLat * 0.5);
        double sinDLon = Math.sin(dLon * 0.5);

        double a = sinDLat * sinDLat
                + Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * sinDLon * sinDLon;
        double clampedA = Math.min(1.0, Math.max(0.0, a));
        double c = 2.0 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1.0 - clampedA));
        return EARTH_RADIUS_M * c;
    }

    /**
     * Sums Haversine distances across sequential valid points, skipping explicit
     * {@code segmentBreak == true} pause boundaries.
     */
    public static double computeTrackDistanceMeters(List<Point> points) {
        if (points == null || points.size() < 2) {
            return 0.0;
        }
        double total = 0.0;
        Point prev = null;
        for (Point pt : points) {
            if (!isValidPoint(pt)) {
                continue;
            }
            if (prev != null && !pt.segmentBreak) {
                total += haversineMeters(prev.lat, prev.lon, pt.lat, pt.lon);
            }
            prev = pt;
        }
        return total;
    }

    /**
     * Douglas-Peucker route simplification using perpendicular distance in meters.
     * Preserves pause-boundary segments independently so {@code segmentBreak} points are never dropped.
     */
    public static List<Point> simplifyDouglasPeucker(List<Point> points, double epsilonMeters) {
        List<Point> out = new ArrayList<>();
        if (points == null || points.isEmpty()) {
            return out;
        }

        List<Point> valid = new ArrayList<>(points.size());
        for (Point pt : points) {
            if (isValidPoint(pt)) {
                valid.add(pt);
            }
        }
        if (valid.size() <= 2) {
            out.addAll(valid);
            return out;
        }

        double eps = Math.max(0.0, Double.isNaN(epsilonMeters) ? 0.0 : epsilonMeters);
        List<List<Point>> segments = new ArrayList<>();
        List<Point> current = new ArrayList<>();
        current.add(valid.get(0));

        for (int i = 1; i < valid.size(); i++) {
            Point pt = valid.get(i);
            if (pt.segmentBreak) {
                segments.add(current);
                current = new ArrayList<>();
                current.add(pt);
            } else {
                current.add(pt);
            }
        }
        segments.add(current);

        for (List<Point> seg : segments) {
            out.addAll(simplifyContiguousSegment(seg, eps));
        }
        return out;
    }

    private static List<Point> simplifyContiguousSegment(List<Point> segment, double epsilonMeters) {
        int n = segment.size();
        if (n <= 2) {
            return new ArrayList<>(segment);
        }

        boolean[] keep = new boolean[n];
        keep[0] = true;
        keep[n - 1] = true;

        Deque<int[]> stack = new ArrayDeque<>();
        stack.push(new int[]{0, n - 1});

        while (!stack.isEmpty()) {
            int[] range = stack.pop();
            int first = range[0];
            int last = range[1];
            double maxDist = -1.0;
            int maxIdx = -1;

            Point start = segment.get(first);
            Point end = segment.get(last);

            for (int i = first + 1; i < last; i++) {
                double d = perpendicularDistanceMeters(segment.get(i), start, end);
                if (d > maxDist) {
                    maxDist = d;
                    maxIdx = i;
                }
            }

            if (maxDist > epsilonMeters && maxIdx != -1) {
                keep[maxIdx] = true;
                stack.push(new int[]{first, maxIdx});
                stack.push(new int[]{maxIdx, last});
            }
        }

        List<Point> simplified = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            if (keep[i]) {
                simplified.add(segment.get(i));
            }
        }
        return simplified;
    }

    private static double perpendicularDistanceMeters(Point pt, Point start, Point end) {
        double meanLatRad = ((start.lat + end.lat) * 0.5) * DEG_TO_RAD;
        double mPerDegLon = METERS_PER_DEG_LAT * Math.cos(meanLatRad);

        double bx = (end.lon - start.lon) * mPerDegLon;
        double by = (end.lat - start.lat) * METERS_PER_DEG_LAT;
        double px = (pt.lon - start.lon) * mPerDegLon;
        double py = (pt.lat - start.lat) * METERS_PER_DEG_LAT;

        double lenSq = bx * bx + by * by;
        if (lenSq <= 1e-12) {
            return Math.hypot(px, py);
        }

        double t = Math.max(0.0, Math.min(1.0, (px * bx + py * by) / lenSq));
        double projX = t * bx;
        double projY = t * by;
        return Math.hypot(px - projX, py - projY);
    }

    /**
     * Standard Google Encoded Polyline Algorithm (precision 5 default ≈ 1.1 m).
     */
    public static String encodePolyline(List<Point> points, int precision) {
        if (points == null || points.isEmpty()) {
            return "";
        }
        int clampedPrec = Math.max(1, Math.min(6, precision));
        double factor = Math.pow(10.0, clampedPrec);

        int prevLat = 0;
        int prevLon = 0;
        StringBuilder out = new StringBuilder(points.size() * 6);

        for (Point pt : points) {
            if (!isValidPoint(pt)) {
                continue;
            }
            int latInt = (int) Math.round(pt.lat * factor);
            int lonInt = (int) Math.round(pt.lon * factor);
            encodeSignedInt(latInt - prevLat, out);
            encodeSignedInt(lonInt - prevLon, out);
            prevLat = latInt;
            prevLon = lonInt;
        }
        return out.toString();
    }

    public static String encodePolyline(List<Point> points) {
        return encodePolyline(points, DEFAULT_POLYLINE_PRECISION);
    }

    private static void encodeSignedInt(int delta, StringBuilder out) {
        int v = delta < 0 ? ~(delta << 1) : (delta << 1);
        while (v >= 0x20) {
            out.append((char) ((0x20 | (v & 0x1f)) + 63));
            v >>>= 5;
        }
        out.append((char) (v + 63));
    }

    /**
     * Decodes a Google Encoded Polyline string into {@code List<Point>}.
     */
    public static List<Point> decodePolyline(String encoded, int precision) {
        List<Point> out = new ArrayList<>();
        if (encoded == null || encoded.isEmpty()) {
            return out;
        }
        int clampedPrec = Math.max(1, Math.min(6, precision));
        double factor = Math.pow(10.0, clampedPrec);

        int index = 0;
        int len = encoded.length();
        int lat = 0;
        int lon = 0;

        while (index < len) {
            int shift = 0;
            int result = 0;
            int b;
            do {
                if (index >= len) {
                    return out;
                }
                b = encoded.charAt(index++) - 63;
                result |= (b & 0x1f) << shift;
                shift += 5;
            } while (b >= 0x20);
            int dLat = (result & 1) != 0 ? ~(result >> 1) : (result >> 1);
            lat += dLat;

            shift = 0;
            result = 0;
            do {
                if (index >= len) {
                    return out;
                }
                b = encoded.charAt(index++) - 63;
                result |= (b & 0x1f) << shift;
                shift += 5;
            } while (b >= 0x20);
            int dLon = (result & 1) != 0 ? ~(result >> 1) : (result >> 1);
            lon += dLon;

            out.add(new Point(lat / factor, lon / factor));
        }
        return out;
    }

    public static BoundingBox computeBoundingBox(List<Point> points) {
        if (points == null || points.isEmpty()) {
            return null;
        }
        double minLat = Double.POSITIVE_INFINITY;
        double maxLat = Double.NEGATIVE_INFINITY;
        double minLon = Double.POSITIVE_INFINITY;
        double maxLon = Double.NEGATIVE_INFINITY;
        boolean found = false;

        for (Point pt : points) {
            if (!isValidPoint(pt)) {
                continue;
            }
            if (pt.lat < minLat) minLat = pt.lat;
            if (pt.lat > maxLat) maxLat = pt.lat;
            if (pt.lon < minLon) minLon = pt.lon;
            if (pt.lon > maxLon) maxLon = pt.lon;
            found = true;
        }
        return found ? new BoundingBox(minLat, maxLat, minLon, maxLon) : null;
    }

    public static String computeBoundingBoxJson(List<Point> points) {
        BoundingBox bbox = computeBoundingBox(points);
        return bbox != null ? bbox.toJson() : null;
    }

    /**
     * Interpolates exact split boundaries ({@code 1000.0} m for km or {@code 1609.344} m for miles).
     */
    public static List<Split> computeSplits(List<Point> points, double splitMeters, boolean includePartial) {
        if (Double.isNaN(splitMeters) || Double.isInfinite(splitMeters) || splitMeters <= 0.0) {
            throw new IllegalArgumentException("Invalid splitMeters: " + splitMeters);
        }
        List<Split> splits = new ArrayList<>();
        if (points == null || points.size() < 2) {
            return splits;
        }

        List<Point> valid = new ArrayList<>(points.size());
        for (Point pt : points) {
            if (isValidPoint(pt)) {
                valid.add(pt);
            }
        }
        if (valid.size() < 2) {
            return splits;
        }

        double cumDist = 0.0;
        double cumActiveMs = 0.0;
        double lastSplitDist = 0.0;
        double lastSplitActiveMs = 0.0;
        double lastSplitSteps = Math.max(0, valid.get(0).cumSteps);
        int splitIndex = 1;
        double nextTarget = splitMeters;

        for (int i = 1; i < valid.size(); i++) {
            Point prev = valid.get(i - 1);
            Point curr = valid.get(i);
            if (curr.segmentBreak) {
                continue;
            }

            double segDist = haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
            long segDt = Math.max(0L, curr.tsMs - prev.tsMs);
            int prevSteps = Math.max(0, prev.cumSteps);
            int currSteps = Math.max(prevSteps, curr.cumSteps);
            int segSteps = currSteps - prevSteps;

            if (segDist > 0.0) {
                while (cumDist + segDist >= nextTarget - 1e-9) {
                    double frac = Math.max(0.0, Math.min(1.0, (nextTarget - cumDist) / segDist));
                    double lat = prev.lat + (curr.lat - prev.lat) * frac;
                    double lon = prev.lon + (curr.lon - prev.lon) * frac;
                    double boundaryActiveMs = cumActiveMs + segDt * frac;
                    double boundarySteps = prevSteps + segSteps * frac;

                    long durationMs = Math.max(0L, Math.round(boundaryActiveMs - lastSplitActiveMs));
                    int steps = Math.max(0, (int) Math.round(boundarySteps - lastSplitSteps));
                    double cadenceSpm = durationMs > 0L
                            ? Math.round((steps / (durationMs / 60_000.0)) * 10.0) / 10.0
                            : 0.0;
                    double paceSecPerUnit = Math.round((durationMs / 1_000.0) * 10.0) / 10.0;

                    splits.add(new Split(
                            splitIndex,
                            splitMeters,
                            durationMs,
                            steps,
                            cadenceSpm,
                            paceSecPerUnit,
                            lat,
                            lon,
                            false
                    ));

                    lastSplitDist = nextTarget;
                    lastSplitActiveMs = boundaryActiveMs;
                    lastSplitSteps = boundarySteps;
                    splitIndex++;
                    nextTarget = splitIndex * splitMeters;
                }
            }

            cumDist += segDist;
            cumActiveMs += segDt;
        }

        if (includePartial && (cumDist - lastSplitDist) >= 10.0) {
            Point lastPt = valid.get(valid.size() - 1);
            double remDist = Math.round((cumDist - lastSplitDist) * 10.0) / 10.0;
            long durationMs = Math.max(0L, Math.round(cumActiveMs - lastSplitActiveMs));
            double endSteps = Math.max(lastSplitSteps, lastPt.cumSteps);
            int steps = Math.max(0, (int) Math.round(endSteps - lastSplitSteps));
            double cadenceSpm = durationMs > 0L
                    ? Math.round((steps / (durationMs / 60_000.0)) * 10.0) / 10.0
                    : 0.0;
            double paceSecPerUnit = remDist > 0.0
                    ? Math.round(((durationMs / 1_000.0) / (remDist / splitMeters)) * 10.0) / 10.0
                    : 0.0;

            splits.add(new Split(
                    splitIndex,
                    remDist,
                    durationMs,
                    steps,
                    cadenceSpm,
                    paceSecPerUnit,
                    lastPt.lat,
                    lastPt.lon,
                    true
            ));
        }

        return splits;
    }

    public static String computeSplitsJson(List<Point> points, double splitMeters) {
        return computeSplitsJson(points, splitMeters, false);
    }

    public static String computeSplitsJson(List<Point> points, double splitMeters, boolean includePartial) {
        List<Split> splits = computeSplits(points, splitMeters, includePartial);
        StringBuilder sb = new StringBuilder();
        sb.append('[');
        for (int i = 0; i < splits.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            sb.append(splits.get(i).toJson());
        }
        sb.append(']');
        return sb.toString();
    }

    /**
     * Computes cumulative elevation gain in meters using a hysteresis deadband (default 3 m)
     * to suppress noisy GPS altitude fluctuations.
     */
    public static double computeElevationGainMeters(List<Point> points) {
        return computeElevationGainMeters(points, DEFAULT_ELEVATION_DEADBAND_M);
    }

    public static double computeElevationGainMeters(List<Point> points, double deadbandM) {
        if (points == null || points.size() < 2) {
            return 0.0;
        }
        double threshold = Math.max(0.0, Double.isNaN(deadbandM) ? 0.0 : deadbandM);
        double gain = 0.0;
        Double anchorAlt = null;

        for (Point pt : points) {
            if (pt == null) {
                continue;
            }
            boolean hasAlt = pt.altM != null && !Double.isNaN(pt.altM) && !Double.isInfinite(pt.altM);
            if (pt.segmentBreak) {
                anchorAlt = hasAlt ? pt.altM : null;
                continue;
            }
            if (!hasAlt) {
                continue;
            }
            double alt = pt.altM;
            if (anchorAlt == null) {
                anchorAlt = alt;
                continue;
            }
            if (alt - anchorAlt >= threshold) {
                gain += (alt - anchorAlt);
                anchorAlt = alt;
            } else if (anchorAlt - alt >= threshold) {
                anchorAlt = alt;
            }
        }

        return Math.round(gain * 10.0) / 10.0;
    }

    /**
     * Encodes points as compact delta-encoded JSON tuples matching {@code encodeCompactTrack}
     * in {@code public/shared/pedometer-geo.js}:
     * {@code [[dtMs, dLatE6, dLonE6, altDeciM, accDeciM, dSteps(, 1)], ...]}.
     */
    public static String encodeCompactTrackJson(long startedAtMs, List<Point> points) {
        if (points == null || points.isEmpty()) {
            return "[]";
        }
        long prevTsMs = startedAtMs;
        int prevLatE6 = 0;
        int prevLonE6 = 0;
        int prevSteps = 0;

        StringBuilder sb = new StringBuilder(points.size() * 32);
        sb.append('[');
        boolean first = true;
        for (Point pt : points) {
            if (!isValidPoint(pt)) {
                continue;
            }
            long dtMs = pt.tsMs - prevTsMs;
            int latE6 = (int) Math.round(pt.lat * 1_000_000.0);
            int lonE6 = (int) Math.round(pt.lon * 1_000_000.0);
            int dLatE6 = latE6 - prevLatE6;
            int dLonE6 = lonE6 - prevLonE6;
            int cumSteps = Math.max(0, pt.cumSteps);
            int dSteps = cumSteps - prevSteps;

            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append('[').append(dtMs)
                    .append(',').append(dLatE6)
                    .append(',').append(dLonE6)
                    .append(',');
            if (pt.altM != null) {
                sb.append(Math.round(pt.altM * 10.0));
            } else {
                sb.append("null");
            }
            sb.append(',');
            if (!Float.isNaN(pt.accuracyM) && !Float.isInfinite(pt.accuracyM) && pt.accuracyM >= 0f) {
                sb.append(Math.round(pt.accuracyM * 10.0f));
            } else {
                sb.append("null");
            }
            sb.append(',').append(dSteps);
            if (pt.segmentBreak) {
                sb.append(",1");
            }
            sb.append(']');

            prevTsMs = pt.tsMs;
            prevLatE6 = latE6;
            prevLonE6 = lonE6;
            prevSteps = cumSteps;
        }
        sb.append(']');
        return sb.toString();
    }

    private static String formatDoubleTrim(double v) {
        if (Math.abs(v - Math.rint(v)) < 1e-9) {
            return String.valueOf(Math.round(v));
        }
        return String.format(Locale.US, "%.3f", v).replaceAll("0+$", "").replaceAll("\\.$", "");
    }
}
