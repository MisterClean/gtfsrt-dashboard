//! Schedule trip identity for archived CTA Bus Tracker observations.

use crate::rt::{Descriptor, RtBuffer};
use crate::schedule::Schedule;
use crate::time::ServiceDate;
use rustc_hash::{FxHashMap, FxHashSet};

type Departures<'a> = FxHashMap<(&'a str, i32), Vec<(u32, Option<u32>)>>;

/// Assigns a descriptor only when the active timetable and tracker evidence
/// agree. Bus Tracker pattern numbers correspond to the last five digits of an
/// eight-digit CTA bus GTFS shape. An inactive pattern can instead be supported
/// by a unique first or last stop headsign at the exact departure time.
pub fn bus_trip_matches(
    schedule: &Schedule,
    buffer: &RtBuffer,
    date: ServiceDate,
) -> Vec<Option<u32>> {
    let mut active_patterns = FxHashSet::default();
    let mut departures = Departures::default();
    for (index, trip) in schedule.trips.iter().enumerate() {
        if !schedule.service_active(trip, date) {
            continue;
        }
        let (_, times) = schedule.trip_times(trip);
        let route = schedule.routes[trip.route as usize].id.as_str();
        let pattern = &schedule.patterns[trip.pattern as usize];
        let pid = pattern_number(&pattern.shape_id);
        if let Some(pid) = pid {
            active_patterns.insert((route, pid));
        }
        if let Some(start) = times.first() {
            departures
                .entry((route, *start))
                .or_default()
                .push((index as u32, pid));
        }
    }

    let match_descriptor = |descriptor: &Descriptor| {
        if descriptor.start_date != date.0 {
            return None;
        }
        let route = buffer.routes.get(descriptor.route);
        let (pattern, destination) = buffer.trips.get(descriptor.trip).split_once(':')?;
        let pid = pattern.parse::<u32>().ok()?;
        let candidates = departures.get(&(route, descriptor.start_time))?;
        let known_pattern = active_patterns.contains(&(route, pid));
        let mut matches = candidates.iter().filter_map(|(index, candidate_pid)| {
            let confirmed = if known_pattern {
                *candidate_pid == Some(pid)
            } else {
                !destination.is_empty()
                    && schedule.trips[*index as usize]
                        .stop_headsigns
                        .as_ref()
                        .is_some_and(|headsigns| headsigns.includes(destination))
            };
            confirmed.then_some(*index)
        });
        let matched = matches.next()?;
        matches.next().is_none().then_some(matched)
    };
    buffer.descriptors.iter().map(match_descriptor).collect()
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
    use crate::schedule::{RouteMeta, ScheduleBuilder, StopMeta};

    const DATE: ServiceDate = ServiceDate(20261104);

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
}
