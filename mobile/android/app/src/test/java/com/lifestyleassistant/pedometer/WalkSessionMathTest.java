package com.lifestyleassistant.pedometer;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Pure JVM JUnit 4 unit tests for {@link WalkSessionMath}, verifying formula parity
 * with {@code public/shared/pedometer-geo.js}.
 */
public class WalkSessionMathTest {

    @Test
    public void computesAccurateHaversineDistancesAndSkipsPauseSegmentBreaks() {
        // 1 degree latitude on WGS84 mean sphere (6,371,000 m) = ~111,194.9 m
        double oneDegLat = WalkSessionMath.haversineMeters(0.0, 0.0, 1.0, 0.0);
        assertTrue("Expected ~111194.9m, got " + oneDegLat, Math.abs(oneDegLat - 111_194.9) < 1.0);

        // NYC (40.7128, -74.0060) to London (51.5074, -0.1278) ≈ 5,570.2 km
        double nycLon = WalkSessionMath.haversineMeters(40.7128, -74.0060, 51.5074, -0.1278);
        assertTrue("Expected ~5570.2km, got " + nycLon, Math.abs(nycLon - 5_570_222.0) < 2_000.0);

        assertEquals(0.0, WalkSessionMath.haversineMeters(37.7749, -122.4194, 37.7749, -122.4194), 1e-9);

        List<WalkSessionMath.Point> trackWithPause = Arrays.asList(
                new WalkSessionMath.Point(0L, 0.0, 0.0, null, 5f, 0f, 0, false),
                new WalkSessionMath.Point(60_000L, 0.001, 0.0, null, 5f, 1.8f, 140, false),
                new WalkSessionMath.Point(600_000L, 0.05, 0.0, null, 5f, 0f, 140, true), // bus jump while paused
                new WalkSessionMath.Point(660_000L, 0.051, 0.0, null, 5f, 1.8f, 280, false)
        );
        double dist = WalkSessionMath.computeTrackDistanceMeters(trackWithPause);
        assertTrue("Expected ~222.39m, got " + dist, Math.abs(dist - 222.39) < 0.5);
    }

    @Test
    public void encodesAndDecodesPolylineWithExactParityToPedGeoJs() {
        List<WalkSessionMath.Point> googleExample = Arrays.asList(
                new WalkSessionMath.Point(38.5, -120.2),
                new WalkSessionMath.Point(40.7, -120.95),
                new WalkSessionMath.Point(43.252, -126.453)
        );
        String encoded = WalkSessionMath.encodePolyline(googleExample, 5);
        assertEquals("_p~iF~ps|U_ulLnnqC_mqNvxq`@", encoded);

        List<WalkSessionMath.Point> decoded = WalkSessionMath.decodePolyline(encoded, 5);
        assertEquals(3, decoded.size());
        for (int i = 0; i < googleExample.size(); i++) {
            assertEquals(googleExample.get(i).lat, decoded.get(i).lat, 1e-5);
            assertEquals(googleExample.get(i).lon, decoded.get(i).lon, 1e-5);
        }

        assertEquals("", WalkSessionMath.encodePolyline(Collections.emptyList(), 5));
        assertTrue(WalkSessionMath.decodePolyline("", 5).isEmpty());
    }

    @Test
    public void simplifiesRouteWithDouglasPeuckerPreservingCornersAndBoundingBox() {
        List<WalkSessionMath.Point> pts = new ArrayList<>();
        for (int i = 0; i <= 20; i++) {
            pts.add(new WalkSessionMath.Point(
                    37.77 + i * 0.00022,
                    -122.42 + (i % 2 == 0 ? 0.0 : 0.000004) // ~0.35m wobble < 2.5m epsilon
            ));
        }
        int cornerIdx = pts.size() - 1;
        for (int j = 1; j <= 10; j++) {
            pts.add(new WalkSessionMath.Point(
                    pts.get(cornerIdx).lat,
                    pts.get(cornerIdx).lon + j * 0.00022
            ));
        }

        List<WalkSessionMath.Point> simplified = WalkSessionMath.simplifyDouglasPeucker(pts, 2.5);
        assertEquals("Should reduce noisy L-shape to start, corner, end", 3, simplified.size());
        assertEquals(pts.get(0).lat, simplified.get(0).lat, 1e-9);
        assertEquals(pts.get(cornerIdx).lat, simplified.get(1).lat, 1e-9);
        assertEquals(pts.get(pts.size() - 1).lon, simplified.get(2).lon, 1e-9);

        WalkSessionMath.BoundingBox bbox = WalkSessionMath.computeBoundingBox(pts);
        assertNotNull(bbox);
        assertEquals(pts.get(0).lat, bbox.minLat, 1e-9);
        assertEquals(pts.get(cornerIdx).lat, bbox.maxLat, 1e-9);

        String bboxJson = WalkSessionMath.computeBoundingBoxJson(pts);
        assertNotNull(bboxJson);
        assertTrue(bboxJson.contains("\"minLat\":37.770000"));
        assertTrue(bboxJson.contains("\"maxLat\":"));
        assertNull(WalkSessionMath.computeBoundingBoxJson(Collections.emptyList()));
    }

    @Test
    public void interpolatesKmAndMiSplitsAndComputesElevationGainHysteresis() {
        long startMs = 1_797_152_400_000L;
        double stepLat = 0.001; // ~111.195 m
        long stepDtMs = 74_130L; // ~1.5 m/s => ~666.7s per km
        int stepSteps = 148; // ~119.8 spm

        List<WalkSessionMath.Point> pts = new ArrayList<>();
        for (int i = 0; i <= 25; i++) {
            double jitter = (i % 2 == 0) ? 1.0 : -1.0;
            double realClimb = (i >= 10 && i <= 15) ? (i - 10) * 4.0 : (i > 15 ? 20.0 : 0.0);
            pts.add(new WalkSessionMath.Point(
                    startMs + i * stepDtMs,
                    i * stepLat,
                    0.0,
                    100.0 + realClimb + jitter,
                    5.0f,
                    1.5f,
                    i * stepSteps,
                    false
            ));
        }

        List<WalkSessionMath.Split> kmSplits = WalkSessionMath.computeSplits(pts, 1_000.0, false);
        assertEquals(2, kmSplits.size());
        assertEquals(1, kmSplits.get(0).splitIndex);
        assertEquals(1_000.0, kmSplits.get(0).distanceM, 1e-6);
        assertEquals(2, kmSplits.get(1).splitIndex);
        assertEquals(0.0089932, kmSplits.get(0).lat, 1e-5);
        assertEquals(0.0179864, kmSplits.get(1).lat, 1e-5);
        assertTrue(Math.abs(kmSplits.get(0).durationMs - 666_667L) < 200L);
        assertTrue(Math.abs(kmSplits.get(0).cadenceSpm - 119.8) < 0.5);

        String splitsJson = WalkSessionMath.computeSplitsJson(pts, 1_000.0);
        assertTrue(splitsJson.startsWith("[{\"splitIndex\":1"));
        assertTrue(splitsJson.contains("\"splitIndex\":2"));

        List<WalkSessionMath.Split> miSplits = WalkSessionMath.computeSplits(pts, WalkSessionMath.MILE_METERS, false);
        assertEquals(1, miSplits.size());
        assertEquals(WalkSessionMath.MILE_METERS, miSplits.get(0).distanceM, 1e-6);

        // Elevation gain hysteresis (3 m deadband) suppresses ±1 m jitter and captures ~20 m climb
        double elevGain = WalkSessionMath.computeElevationGainMeters(pts, 3.0);
        assertTrue("Expected ~20m elevation gain, got " + elevGain, elevGain >= 18.0 && elevGain <= 22.0);
    }

    @Test
    public void encodesCompactTrackJsonMatchingJsDeltaTuples() {
        long startMs = 1_797_148_800_000L;
        List<WalkSessionMath.Point> pts = Arrays.asList(
                new WalkSessionMath.Point(startMs, 37.774901, -122.419402, 12.4, 5.2f, 0f, 0, false),
                new WalkSessionMath.Point(startMs + 4_000L, 37.774955, -122.419402, null, 4.8f, 1.5f, 8, false),
                new WalkSessionMath.Point(startMs + 64_000L, 37.776000, -122.418000, 15.0, 7.5f, 0f, 8, true)
        );
        String json = WalkSessionMath.encodeCompactTrackJson(startMs, pts);
        assertEquals(
                "[[0,37774901,-122419402,124,52,0],[4000,54,0,null,48,8],[60000,1045,1402,150,75,0,1]]",
                json
        );
    }
}
