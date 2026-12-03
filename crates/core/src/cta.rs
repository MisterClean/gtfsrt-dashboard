//! Schedule trip identity for archived CTA Bus Tracker observations.

use crate::geo::distance;
use crate::rt::{Descriptor, RtBuffer};
use crate::schedule::{Pattern, Schedule, Trip};
use crate::time::ServiceDate;
use rustc_hash::FxHashMap;

const METERS_PER_FOOT: f32 = 0.3048;
const MIN_LEAD_IN_M: f32 = 90.0;
const MIN_LEAD_SPEED_MPS: f32 = 2.0;
const MAX_LEAD_SPEED_MPS: f32 = 15.0;
const MAX_LEAD_TIME_S: i32 = 180;
const RIVAL_DEPARTURE_S: i32 = 30;
const MIN_PACE_SPAN_M: f32 = 180.0;
const MAX_PACE_SPAN_M: f32 = 750.0;

#[derive(Clone, Copy)]
struct Departure {
    time: i32,
    trip: u32,
    pid: Option<u32>,
}

#[derive(Clone, Copy)]
enum Match {
    Exact(u32),
    Approach(u32),
}

impl Match {
    fn trip(self) -> u32 {
        match self {
            Self::Exact(trip) | Self::Approach(trip) => trip,
        }
    }
}

/// Assigns a descriptor only when the active timetable and tracker evidence
/// agree. Bus Tracker pattern numbers correspond to the last five digits of an
/// eight-digit CTA bus GTFS shape. An inactive pattern can instead be supported
/// by a unique first or last stop headsign at the exact departure time.
/// Where CTA publishes the first pickup partway along a known pattern, an
/// earlier tracker start can identify the trip via its scheduled approach.
pub fn bus_trip_matches(
    schedule: &Schedule,
    buffer: &RtBuffer,
    date: ServiceDate,
) -> Vec<Option<u32>> {
    let mut active_patterns = FxHashMap::default();
    let mut departures: FxHashMap<&str, Vec<Departure>> = FxHashMap::default();
    for (index, trip) in schedule.trips.iter().enumerate() {
        if !schedule.service_active(trip, date) {
            continue;
        }
        let (_, times) = schedule.trip_times(trip);
        let route = schedule.routes[trip.route as usize].id.as_str();
        let pattern = &schedule.patterns[trip.pattern as usize];
        let pid = pattern_number(&pattern.shape_id);
        if let Some(pid) = pid {
            active_patterns
                .entry((route, pid))
                .and_modify(|pattern| {
                    if *pattern != Some(trip.pattern) {
                        *pattern = None;
                    }
                })
                .or_insert(Some(trip.pattern));
        }
        if let Some(start) = times.first() {
            departures.entry(route).or_default().push(Departure {
                time: *start,
                trip: index as u32,
                pid,
            });
        }
    }
    for route in departures.values_mut() {
        route.sort_unstable_by_key(|departure| departure.time);
    }

    let match_descriptor = |descriptor: &Descriptor| {
        if descriptor.start_date != date.0 || descriptor.start_time < 0 {
            return None;
        }
        let route = buffer.routes.get(descriptor.route);
        let (pattern, destination) = buffer.trips.get(descriptor.trip).split_once(':')?;
        let pid = pattern.parse::<u32>().ok()?;
        let candidates = departures.get(route)?;
        let pattern = active_patterns.get(&(route, pid));
        let start = descriptor.start_time;
        let exact_start = candidates.partition_point(|departure| departure.time < start);
        let mut exact = candidates[exact_start..]
            .iter()
            .take_while(|departure| departure.time == start)
            .filter(|departure| {
                let trip = &schedule.trips[departure.trip as usize];
                if pattern.is_some() {
                    departure.pid == Some(pid)
                } else {
                    matches_destination(trip, destination)
                }
            });
        if let Some(matched) = exact.next() {
            return exact.next().is_none().then_some(Match::Exact(matched.trip));
        }
        let pattern = &schedule.patterns[pattern.copied().flatten()? as usize];
        if destination.is_empty() {
            return None;
        }
        let window_start = candidates
            .partition_point(|departure| departure.time < start.saturating_sub(RIVAL_DEPARTURE_S));
        let mut approach = None;
        for departure in candidates[window_start..]
            .iter()
            .take_while(|departure| departure.time <= start.saturating_add(MAX_LEAD_TIME_S))
        {
            let trip = &schedule.trips[departure.trip as usize];
            let lead_time = departure.time - start;
            if departure.pid == Some(pid) {
                if approach.is_some()
                    || lead_time <= 0
                    || !matches_destination(trip, destination)
                    || !matches_approach(schedule, trip, pattern, lead_time)
                {
                    return None;
                }
                approach = Some(Match::Approach(departure.trip));
            } else if lead_time <= RIVAL_DEPARTURE_S && matches_destination(trip, destination) {
                return None;
            }
        }
        approach
    };

    let matches: Vec<_> = buffer.descriptors.iter().map(match_descriptor).collect();
    if matches
        .iter()
        .any(|matched| matches!(matched, Some(Match::Approach(_))))
    {
        resolve_approach_matches(schedule.trips.len(), buffer, matches)
    } else {
        matches
            .into_iter()
            .map(|matched| matched.map(Match::trip))
            .collect()
    }
}

fn matches_destination(trip: &Trip, destination: &str) -> bool {
    !destination.is_empty()
        && trip
            .stop_headsigns
            .as_ref()
            .is_some_and(|headsigns| headsigns.includes(destination))
}

fn matches_approach(schedule: &Schedule, trip: &Trip, pattern: &Pattern, lead_time: i32) -> bool {
    // A trip whose earlier stops are published already has an exact departure
    // to match. CTA stores its published distances in feet.
    let Some((0, last)) = pattern.passenger_stops() else {
        return false;
    };
    let Some(lead_in_m) = trip
        .first_pickup_shape_dist
        .map(|feet| feet * METERS_PER_FOOT)
    else {
        return false;
    };
    let projected_m = pattern.stop_s[0];
    if pattern.synthetic_shape
        || lead_in_m < MIN_LEAD_IN_M
        || (lead_in_m - projected_m).abs() > (lead_in_m * 0.25).max(30.0)
    {
        return false;
    }
    let line = &schedule.polylines[schedule.pattern_line[trip.pattern as usize] as usize];
    let origin_stop = &schedule.stops[pattern.stops[0] as usize];
    let pickup = line.frame.to_xy(origin_stop.lat, origin_stop.lon);
    // A shape can double back to its origin or project a stop from an adjacent
    // road. Require a physically distinct first stop close to the approach.
    if distance(pickup, line.xy[0]) < MIN_LEAD_IN_M / 2.0
        || distance(pickup, line.point_at(projected_m)) > 35.0
    {
        return false;
    }
    let seconds = lead_time as f32;
    let speed = lead_in_m / seconds;
    if !(MIN_LEAD_SPEED_MPS..=MAX_LEAD_SPEED_MPS).contains(&speed) {
        return false;
    }
    let Some((index, span_m)) = pattern.stop_s[..=last]
        .iter()
        .enumerate()
        .map(|(index, &s)| (index, s - projected_m))
        .find(|(_, span)| *span >= MIN_PACE_SPAN_M)
        .filter(|(_, span)| *span <= MAX_PACE_SPAN_M)
    else {
        return false;
    };
    // Compare with the pace implied by the published departure and downstream
    // arrival. Report timestamps and actual arrival times play no part.
    let (arrivals, departures) = schedule.trip_times(trip);
    let estimated_seconds = (arrivals[index] - departures[0]) as f32 * lead_in_m / span_m;
    estimated_seconds > 0.0
        && (seconds - estimated_seconds).abs() <= (estimated_seconds * 0.35).max(12.0)
}

fn resolve_approach_matches(
    trip_count: usize,
    buffer: &RtBuffer,
    matches: Vec<Option<Match>>,
) -> Vec<Option<u32>> {
    let mut claims = vec![0_u32; trip_count];
    let mut vehicles = vec![None; matches.len()];
    let mut conflicting = vec![false; matches.len()];
    for fix in &buffer.fixes {
        let index = fix.descriptor as usize;
        let Some(matched) = matches[index] else {
            continue;
        };
        if let Some(vehicle) = vehicles[index] {
            conflicting[index] |= vehicle != fix.vehicle;
        } else {
            // Eviction keeps the descriptor interner intact. Count a claim only
            // when at least one fix for that descriptor is still in the buffer.
            vehicles[index] = Some(fix.vehicle);
            claims[matched.trip() as usize] += 1;
        }
    }
    matches
        .into_iter()
        .enumerate()
        .map(|(index, matched)| match matched? {
            Match::Exact(trip) => Some(trip),
            Match::Approach(trip) => {
                (claims[trip as usize] == 1 && vehicles[index].is_some() && !conflicting[index])
                    .then_some(trip)
            }
        })
        .collect()
}

fn pattern_number(shape: &str) -> Option<u32> {
    if shape.len() == 8 && shape.bytes().all(|byte| byte.is_ascii_digit()) {
        shape[3..].parse().ok()
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rt::RawFix;
    use crate::schedule::{RouteMeta, ScheduleBuilder, StopMeta, StopTimeOptions};

    const DATE: ServiceDate = ServiceDate(20261104);
    const TRACKER_START: &str = "08:00:00";
    const PICKUP_START: i32 = 8 * 3600 + 60;

    fn schedule() -> Schedule {
        let mut builder = ScheduleBuilder::new("cta-test");
        builder.add_route(RouteMeta {
            id: "22".into(),
            route_type: Some(3),
            short_name: "22".into(),
            long_name: "Clark".into(),
            color: String::new(),
            text_color: String::new(),
        });
        builder.add_stop(StopMeta {
            id: "A".into(),
            lat: 41.9,
            lon: -87.65,
            code: String::new(),
            name: "A".into(),
        });
        builder.add_stop(StopMeta {
            id: "B".into(),
            lat: 41.91,
            lon: -87.65,
            code: String::new(),
            name: "B".into(),
        });
        builder.add_calendar_date("weekday", DATE.0, 1);
        for (trip, shape, start, destination) in [
            ("direct", "22000427", 29_280, " Clark Street "),
            ("same start", "22000900", 29_280, "Howard"),
            ("different start", "22000427", 30_000, "Clark Street"),
            ("ambiguous 1", "22000427", 30_600, "Clark Street"),
            ("ambiguous 2", "22000427", 30_600, "Clark Street"),
        ] {
            builder.add_shape_point(shape, 1, 41.9, -87.65);
            builder.add_shape_point(shape, 2, 41.91, -87.65);
            builder.add_trip(trip, "22", "weekday", Some(0), Some(shape), "");
            builder.add_trip_stop_headsign(trip, 2, destination);
            builder.add_stop_time(trip, "A", 1, Some(start), Some(start), None);
            builder.add_stop_time(trip, "B", 2, Some(start + 60), Some(start + 60), None);
        }
        builder.build().unwrap()
    }

    #[test]
    fn corroborates_departures_and_rejects_conflicting_or_ambiguous_descriptors() {
        let schedule = schedule();
        let mut buffer = RtBuffer::default();
        for (trip, start, date) in [
            ("427:howard", "08:08:00", "20261104"),
            ("999:clark street", "08:08:00", "20261104"),
            ("900:clark street", "08:20:00", "20261104"),
            ("427:clark street", "08:30:00", "20261104"),
            ("427:clark street", "08:08:00", "20261105"),
        ] {
            buffer.push(RawFix {
                fetch: 1_793_809_000.0,
                timestamp: 1_793_809_000.0,
                lat: 41.9,
                lon: -87.65,
                trip_id: Some(trip.as_bytes()),
                vehicle_id: Some(b"bus"),
                route_id: Some(b"22"),
                start_date: Some(date.as_bytes()),
                start_time: Some(start.as_bytes()),
                occupancy: -1,
                differential: false,
            });
        }
        let direct = Some(schedule.trip_lookup["direct"]);
        assert_eq!(
            bus_trip_matches(&schedule, &buffer, DATE),
            [direct, direct, None, None, None]
        );
    }

    fn approach_schedule(
        first_stop_m: f64,
        first_shape_feet: Option<f32>,
        trips: &[(&str, i32, bool)],
    ) -> Schedule {
        let mut builder = ScheduleBuilder::new("cta-approach");
        builder.add_route(RouteMeta {
            id: "22".into(),
            route_type: Some(3),
            short_name: "22".into(),
            long_name: "Clark".into(),
            color: String::new(),
            text_color: String::new(),
        });
        builder.add_calendar_date("weekday", DATE.0, 1);
        builder.add_calendar_date("other day", DATE.0 + 1, 1);
        let latitude = |position: f64| 41.9 + position / 111_320.0;
        for shape in ["22000427", "22000900", "33000427"] {
            builder.add_shape_point(shape, 1, latitude(0.0), -87.65);
            builder.add_shape_point(shape, 2, latitude(1_200.0), -87.65);
        }
        for (index, distance) in [first_stop_m, 480.0, 720.0].into_iter().enumerate() {
            builder.add_stop(StopMeta {
                id: index.to_string(),
                lat: latitude(distance),
                lon: -87.65,
                code: String::new(),
                name: String::new(),
            });
        }
        for (index, (shape, start, active)) in trips.iter().copied().enumerate() {
            let trip = index.to_string();
            let service = if active { "weekday" } else { "other day" };
            builder.add_trip(&trip, "22", service, Some(0), Some(shape), "");
            builder.add_trip_stop_headsign(&trip, 0, "Clark Street");
            for stop in 0..3 {
                let time = start + stop * 60;
                let options = if stop == 0 {
                    StopTimeOptions {
                        shape_dist_traveled: first_shape_feet,
                        ..StopTimeOptions::default()
                    }
                } else {
                    StopTimeOptions::default()
                };
                builder.add_stop_time_with_options(
                    &trip,
                    &stop.to_string(),
                    stop,
                    Some(time),
                    Some(time),
                    options,
                );
            }
        }
        builder.build().unwrap()
    }

    fn approach_fix<'a>(descriptor: &'a str, start: &'a str, vehicle: &'a str) -> RawFix<'a> {
        RawFix {
            fetch: 1_793_809_000.0,
            timestamp: 1_793_809_000.0,
            lat: 41.9,
            lon: -87.65,
            trip_id: Some(descriptor.as_bytes()),
            vehicle_id: Some(vehicle.as_bytes()),
            route_id: Some(b"22"),
            start_date: Some(b"20261104"),
            start_time: Some(start.as_bytes()),
            occupancy: -1,
            differential: false,
        }
    }

    #[test]
    fn matches_earlier_tracker_start_with_a_published_approach_and_timetable_pace() {
        let schedule = approach_schedule(
            240.0,
            Some(240.0 / METERS_PER_FOOT),
            &[
                ("22000427", PICKUP_START, true),
                ("22000427", PICKUP_START + 60, false),
            ],
        );
        let mut buffer = RtBuffer::default();
        for (descriptor, start) in [
            ("427:clark street", TRACKER_START),
            ("427:clark street", "07:59:38"),
            ("427:clark street", "07:59:15"),
            ("427:clark street", "07:56:00"),
            ("427:clark street", "08:01:30"),
            ("427:other destination", TRACKER_START),
            ("427:", TRACKER_START),
            ("999:clark street", TRACKER_START),
        ] {
            buffer.push(approach_fix(descriptor, start, "bus"));
        }
        assert_eq!(
            bus_trip_matches(&schedule, &buffer, DATE),
            [Some(0), None, None, None, None, None, None, None]
        );
    }

    #[test]
    fn rejects_an_approach_without_consistent_published_and_mapped_geometry() {
        let trips = [("22000427", PICKUP_START, true)];
        let mut buffer = RtBuffer::default();
        buffer.push(approach_fix("427:clark street", TRACKER_START, "bus"));
        let schedule = approach_schedule(0.0, Some(240.0 / METERS_PER_FOOT), &trips);
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None]);
        let schedule = approach_schedule(240.0, None, &trips);
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None]);
    }

    #[test]
    fn declines_an_approach_when_a_competing_trip_departs_nearby() {
        let mut buffer = RtBuffer::default();
        buffer.push(approach_fix("427:clark street", TRACKER_START, "bus"));
        for rival in [
            ("22000427", PICKUP_START + 15, true),
            ("22000900", PICKUP_START - 60, true),
            ("22000900", PICKUP_START - 85, true),
        ] {
            let schedule = approach_schedule(
                240.0,
                Some(240.0 / METERS_PER_FOOT),
                &[("22000427", PICKUP_START, true), rival],
            );
            assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None]);
        }
    }

    #[test]
    fn declines_an_approach_when_the_tracker_pattern_identifies_two_active_shapes() {
        let schedule = approach_schedule(
            240.0,
            Some(240.0 / METERS_PER_FOOT),
            &[
                ("22000427", PICKUP_START, true),
                ("33000427", PICKUP_START + 600, true),
            ],
        );
        let mut buffer = RtBuffer::default();
        buffer.push(approach_fix("427:clark street", TRACKER_START, "bus"));
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None]);
    }

    #[test]
    fn uses_the_reported_service_date_for_an_approach_after_midnight() {
        let schedule = approach_schedule(
            240.0,
            Some(240.0 / METERS_PER_FOOT),
            &[("22000427", 24 * 3600 + 60, true)],
        );
        let mut buffer = RtBuffer::default();
        let fix = approach_fix("427:clark street", "24:00:00", "bus");
        buffer.push(fix);
        buffer.push(RawFix {
            start_date: Some(b"20261105"),
            ..fix
        });
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [Some(0), None]);
    }

    #[test]
    fn an_evicted_descriptor_cannot_veto_a_buffered_approach() {
        let schedule = approach_schedule(
            240.0,
            Some(240.0 / METERS_PER_FOOT),
            &[("22000427", PICKUP_START, true)],
        );
        for (stale_start, stale_match) in [("08:01:00", Some(0)), ("08:00:10", None)] {
            let mut buffer = RtBuffer::default();
            let stale = approach_fix("427:clark street", stale_start, "old bus");
            buffer.push(stale);
            let fresh = approach_fix("427:clark street", TRACKER_START, "bus");
            buffer.push(RawFix {
                fetch: fresh.fetch + 60.0,
                timestamp: fresh.timestamp + 60.0,
                ..fresh
            });
            buffer.evict_before(fresh.fetch as i64 + 30);
            assert_eq!(buffer.fixes.len(), 1);
            assert_eq!(
                bus_trip_matches(&schedule, &buffer, DATE),
                [stale_match, Some(0)]
            );
        }
    }

    #[test]
    fn rejects_conflicting_approach_assignments_and_preserves_exact_match() {
        let schedule = approach_schedule(
            240.0,
            Some(240.0 / METERS_PER_FOOT),
            &[("22000427", PICKUP_START, true)],
        );
        let matched = Some(0);
        let mut buffer = RtBuffer::default();
        buffer.push(approach_fix("427:clark street", TRACKER_START, "bus"));
        buffer.push(approach_fix(
            "427:clark street",
            TRACKER_START,
            "another bus",
        ));
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None]);

        let mut buffer = RtBuffer::default();
        buffer.push(approach_fix("427:clark street", TRACKER_START, "bus"));
        buffer.push(approach_fix("427:clark street", "08:00:10", "bus"));
        assert_eq!(bus_trip_matches(&schedule, &buffer, DATE), [None, None]);

        buffer.push(approach_fix("427:clark street", "08:01:00", "third bus"));
        assert_eq!(
            bus_trip_matches(&schedule, &buffer, DATE),
            [None, None, matched]
        );
    }
}
