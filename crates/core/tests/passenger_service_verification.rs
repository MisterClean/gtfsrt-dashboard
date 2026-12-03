use transit_core::cube::Coverage;
use transit_core::day::{DayResult, process_day};
use transit_core::library::Library;
use transit_core::report::{Merged, Selection, network_map, string_line};
use transit_core::rt::{RawFix, RtBuffer};
use transit_core::schedule::{
    RouteMeta, Schedule, ScheduleBuilder, StopAccess, StopMeta, StopTimeOptions,
};
use transit_core::time::{Clock, ServiceDate};

const DATE: ServiceDate = ServiceDate(20261120);
const START: i32 = 8 * 3600 + 600;
const FINISH: i32 = START + 120;
const ROUTE: &str = "example";
const TRIP: &str = "example-trip";
const LATITUDE: f64 = 41.9;
const LONGITUDE: f64 = -87.65;

fn latitude(meters: i32) -> f64 {
    LATITUDE + f64::from(meters) / 111_320.0
}

fn route_builder(digest: &str) -> ScheduleBuilder {
    let mut builder = ScheduleBuilder::new(digest);
    builder.add_calendar_date("weekday", DATE.0, 1);
    builder.add_route(RouteMeta {
        id: ROUTE.into(),
        short_name: ROUTE.into(),
        long_name: String::new(),
        route_type: Some(3),
        color: String::new(),
        text_color: String::new(),
    });
    builder
}

fn add_stop(builder: &mut ScheduleBuilder, id: &str, lat: f64, lon: f64) {
    builder.add_stop(StopMeta {
        id: id.into(),
        name: id.into(),
        code: String::new(),
        lat,
        lon,
    });
}

fn add_fix(buffer: &mut RtBuffer, timestamp: f64, trip: &str, lat: f64, lon: f64, occupancy: i8) {
    buffer.push(RawFix {
        fetch: timestamp,
        timestamp,
        lat: lat as f32,
        lon: lon as f32,
        trip_id: Some(trip.as_bytes()),
        vehicle_id: Some(trip.as_bytes()),
        route_id: Some(ROUTE.as_bytes()),
        start_date: Some(b"20261120"),
        start_time: None,
        occupancy,
        differential: false,
    });
}

fn schedule() -> Schedule {
    let mut builder = route_builder("passenger-boundaries");
    builder.add_shape_point("shape", 1, latitude(0), LONGITUDE);
    builder.add_shape_point("shape", 2, latitude(4000), LONGITUDE);
    builder.add_trip(TRIP, ROUTE, "weekday", Some(0), Some("shape"), "");
    for (index, (id, meters, time)) in [
        ("origin", 1000, START),
        ("middle", 2000, START + 60),
        ("destination", 3000, FINISH),
    ]
    .into_iter()
    .enumerate()
    {
        add_stop(&mut builder, id, latitude(meters), LONGITUDE);
        builder.add_stop_time(
            TRIP,
            id,
            index as i32 + 1,
            Some(time),
            Some(time),
            Some(true),
        );
    }
    let schedule = builder.build().unwrap();
    let pattern = &schedule.patterns[0];
    assert_eq!(pattern.shape_id, "shape");
    assert!(!pattern.synthetic_shape);
    assert!((990.0..1010.0).contains(&pattern.stop_s[0]));
    assert!((990.0..1010.0).contains(&(pattern.length_m - pattern.stop_s[2])));
    schedule
}

fn analyze(schedule: &Schedule, positions: &[(i32, i32)]) -> DayResult {
    let clock = Clock::fixed(-6 * 3600);
    let origin = clock.service_origin(DATE).unwrap();
    let mut buffer = RtBuffer::default();
    for &(elapsed, meters) in positions {
        let timestamp = (origin + i64::from(START + elapsed)) as f64;
        add_fix(&mut buffer, timestamp, TRIP, latitude(meters), LONGITUDE, 0);
    }
    run_day(schedule, &mut buffer, &clock)
}

fn run_day(schedule: &Schedule, buffer: &mut RtBuffer, clock: &Clock) -> DayResult {
    process_day(schedule, buffer, DATE, clock, &Coverage::complete(), &[]).unwrap()
}

fn merged_day(schedule: &Schedule, result: DayResult) -> (Library, Merged) {
    let mut library = Library::default();
    library.add_schedule(&schedule.meta());
    library.add_day(result.cube, Some(result.events)).unwrap();
    let merged = Merged::compute(
        &library,
        Selection {
            dates: vec![DATE.0],
            mode: Default::default(),
            early_s: -60,
            late_s: 300,
            periods: Default::default(),
        },
    );
    (library, merged)
}

#[test]
fn early_departure_and_late_arrival_survive_deadheading_and_terminal_jitter() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[
            (-900, 100),
            (-840, 600),
            (-780, 990),
            (-720, 1015),
            (-660, 990),
            (-600, 1018),
            (-540, 1010),
            (-480, 1000),
            (-440, 1200),
            (-380, 1500),
            (-300, 1800),
            (-120, 1990),
            (-30, 1990),
            (40, 2020),
            (120, 2190),
            (180, 2400),
            (240, 2600),
            (300, 2800),
            (470, 2950),
            (510, 2990),
            (580, 3000),
            (640, 2990),
            (700, 3010),
            (760, 3050),
            (820, 3400),
            (880, 3900),
        ],
    );

    let [run] = result.cube.trips.as_slice() else {
        panic!("expected one measured passenger run");
    };
    assert!(run.complete(), "{run:?}");
    let [departure, middle, arrival] = result.events.as_slice() else {
        panic!("expected one event per passenger stop");
    };
    assert!(departure.observed - departure.scheduled < -400);
    assert!(arrival.observed - arrival.scheduled > 360);
    assert_eq!(
        (run.first_observed, run.last_observed),
        (departure.observed, arrival.observed)
    );
    assert!(middle.observed > departure.observed && middle.observed < arrival.observed);
    let meters = result.cube.quality.meters_kept;
    assert!((1948.0..1952.0).contains(&meters), "measured {meters} m");
    let measured_seconds = result.cube.quality.seconds_kept;
    let between_terminals = f64::from(arrival.observed - departure.observed);
    assert!((measured_seconds - between_terminals).abs() < 2.0);
    assert_eq!(result.cube.quality.trips_observed, 1);
    assert_eq!(result.cube.quality.trips_complete, 1);

    let (first_observed, last_observed) = (run.first_observed, run.last_observed);
    let (library, merged) = merged_day(&schedule, result);
    let map = network_map(&library, &merged, Some(ROUTE));
    assert!(!map.features.is_empty());
    assert!(
        map.features
            .iter()
            .flat_map(|feature| &feature.path)
            .all(|point| (latitude(800)..=latitude(3200)).contains(&f64::from(point[1])))
    );
    let graph = string_line(&library, &merged, ROUTE, 0, DATE.0).unwrap();
    let [graph_run] = graph.trips.as_slice() else {
        panic!("expected one string-line trace");
    };
    assert_eq!(graph_run.observed.len(), 3);
    assert_eq!(graph_run.observed[0].0, first_observed);
    assert_eq!(graph_run.observed[2].0, last_observed);
}

#[test]
fn a_post_terminal_only_trace_never_creates_passenger_service() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[
            (200, 3050),
            (260, 3100),
            (320, 3070),
            (380, 3400),
            (440, 3800),
        ],
    );

    assert!(
        result.cube.quality.fixes_on_day > 0,
        "descriptor must match"
    );
    assert_eq!(result.cube.quality.trips_scheduled, 1);
    assert_eq!(result.cube.quality.trips_observed, 0);
    assert_eq!(result.cube.quality.trips_complete, 0);
    assert_eq!(result.cube.quality.pairs_kept, 0);
    assert!(result.cube.seg_hours.is_empty());
    assert!(result.cube.route_vehicles.is_empty());
    assert!(result.cube.trips.is_empty());
    assert!(result.events.is_empty());
    assert!(result.cube.route_hours.iter().all(|row| {
        row.service_seconds_observed == 0.0
            && row.occupancy.iter().sum::<u32>() == 0
            && row.headways.count == 0
    }));
}

#[test]
fn a_sparse_reappearance_beyond_the_terminal_does_not_complete_a_trip() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[(0, 980), (60, 1300), (120, 1600), (600, 3200), (660, 3550)],
    );

    let [run] = result.cube.trips.as_slice() else {
        panic!("expected the measured beginning to remain visible");
    };
    assert!(run.coverage > 0.2 && run.coverage < 0.4, "{run:?}");
    assert_eq!(run.last_observed, START + 120);
    assert_eq!(run.end_deviation, None);
    assert_eq!(result.cube.quality.trips_complete, 0);
    assert_eq!(result.cube.quality.trips_observed, 0);
    assert!(result.events.iter().all(|event| event.stop_index == 0));
    let service: f64 = result
        .cube
        .route_hours
        .iter()
        .map(|row| row.service_seconds_observed)
        .sum();
    assert!(
        (100.0..120.0).contains(&service),
        "{service} measured seconds"
    );
}

#[test]
fn dropoff_only_calls_record_arrivals_without_creating_boarding_headways() {
    let mut builder = route_builder("passenger-rules");
    builder.add_shape_point("shape", 1, latitude(0), LONGITUDE);
    builder.add_shape_point("shape", 2, latitude(4500), LONGITUDE);
    let clock = Clock::fixed(-6 * 3600);
    let service_origin = clock.service_origin(DATE).unwrap();
    let mut buffer = RtBuffer::default();
    for trip_index in 0..3 {
        let trip = format!("run-{trip_index}");
        let start = START + trip_index * 600;
        builder.add_trip(&trip, ROUTE, "weekday", Some(0), Some("shape"), "");
        for (index, (id, meters, offset, pickup, drop_off)) in [
            ("pullout", 250, 25, 1, 1),
            ("first", 1000, 100, 2, 1),
            ("alight", 2000, 200, 1, 0),
            ("skip", 2500, 250, 1, 1),
            ("last", 3000, 300, 1, 3),
            ("pullin", 4000, 400, 1, 1),
        ]
        .into_iter()
        .enumerate()
        {
            add_stop(&mut builder, id, latitude(meters), LONGITUDE);
            builder.add_stop_time_with_options(
                &trip,
                id,
                index as i32 + 1,
                Some(start + offset),
                Some(start + offset + 30),
                StopTimeOptions {
                    timepoint: Some(true),
                    access: StopAccess::from_gtfs(pickup, drop_off),
                    ..Default::default()
                },
            );
        }
        for tick in 0..=18 {
            let meters = tick * 250;
            let timestamp = (service_origin + i64::from(start + meters / 10)) as f64;
            add_fix(
                &mut buffer,
                timestamp,
                &trip,
                latitude(meters),
                LONGITUDE,
                -1,
            );
        }
    }
    let schedule = builder.build().unwrap();
    let pattern = &schedule.patterns[0];
    assert!(!pattern.synthetic_shape);
    let (first, last) = pattern.passenger_stops().unwrap();
    assert!(pattern.stop_s[first] > 900.0);
    assert!(pattern.length_m - pattern.stop_s[last] > 1400.0);
    let result = run_day(&schedule, &mut buffer, &clock);

    for events in result.events.as_chunks::<3>().0 {
        assert_eq!(
            events
                .iter()
                .map(|event| event.stop_index)
                .collect::<Vec<_>>(),
            [1, 2, 4]
        );
        let start = events[0].scheduled - 130;
        assert_eq!(events[1].scheduled, start + 200);
        assert_eq!(events[2].scheduled, start + 300);
        assert!(events[1].observed < events[1].scheduled);
    }
    assert_eq!(result.events.len(), 9);
    assert_eq!(result.cube.quality.trips_complete, 3);
    assert_eq!(
        result
            .cube
            .route_hours
            .iter()
            .map(|row| row.sched_headway_count)
            .sum::<u32>(),
        2
    );
    assert_eq!(
        result
            .cube
            .route_hours
            .iter()
            .map(|row| row.headways.count)
            .sum::<u32>(),
        2
    );
    let (library, merged) = merged_day(&schedule, result);
    let graph = string_line(&library, &merged, ROUTE, 0, DATE.0).unwrap();
    assert!(
        graph
            .trips
            .iter()
            .all(|trip| trip.boarding == [true, false, false])
    );
}

#[test]
fn loop_variants_align_each_terminal_visit_to_its_own_position() {
    let mut builder = route_builder("variant-loop");
    let corners = [
        (LATITUDE, LONGITUDE),
        (LATITUDE + 0.004, LONGITUDE),
        (LATITUDE + 0.004, LONGITUDE + 0.004),
        (LATITUDE, LONGITUDE + 0.004),
        (LATITUDE, LONGITUDE),
    ];
    for (index, (lat, lon)) in corners.into_iter().enumerate() {
        builder.add_shape_point("loop", index as i32, lat, lon);
    }
    for (id, corner) in [("Station", 0), ("Main only", 1), ("Variant only", 2)] {
        let (lat, lon) = corners[corner];
        add_stop(&mut builder, id, lat, lon);
    }
    let clock = Clock::fixed(-6 * 3600);
    let service_origin = clock.service_origin(DATE).unwrap();
    let mut buffer = RtBuffer::default();
    for (index, (trip, middle, middle_seconds)) in [
        ("main-1", "Main only", 160),
        ("main-2", "Main only", 160),
        ("variant", "Variant only", 320),
        ("variant-first-stop-unseen", "Variant only", 320),
    ]
    .into_iter()
    .enumerate()
    {
        let start = START + index as i32 * 900;
        builder.add_trip(trip, ROUTE, "weekday", Some(0), Some("loop"), "");
        for (sequence, (stop, seconds)) in
            [("Station", 0), (middle, middle_seconds), ("Station", 640)]
                .into_iter()
                .enumerate()
        {
            builder.add_stop_time(
                trip,
                stop,
                sequence as i32,
                Some(start + seconds),
                Some(start + seconds),
                None,
            );
        }
        for (segment, edge) in corners.windows(2).enumerate() {
            let [(from_lat, from_lon), (to_lat, to_lon)] = edge else {
                unreachable!()
            };
            for tick in 0..=8 {
                if trip == "variant-first-stop-unseen" && segment == 0 && tick < 4 {
                    continue;
                }
                let fraction = f64::from(tick) / 8.0;
                let seconds = start + segment as i32 * 160 + tick * 20;
                let timestamp = (service_origin + i64::from(seconds)) as f64;
                add_fix(
                    &mut buffer,
                    timestamp,
                    trip,
                    from_lat + (to_lat - from_lat) * fraction,
                    from_lon + (to_lon - from_lon) * fraction,
                    -1,
                );
            }
        }
    }
    let schedule = builder.build().unwrap();
    assert_eq!(schedule.patterns.len(), 2);
    for pattern in &schedule.patterns {
        assert!(!pattern.synthetic_shape);
        assert!((1550.0..1560.0).contains(&pattern.stop_s[2]));
    }
    let result = run_day(&schedule, &mut buffer, &clock);
    assert_eq!(result.cube.quality.trips_complete, 3);
    let (library, merged) = merged_day(&schedule, result);
    let graph = string_line(&library, &merged, ROUTE, 0, DATE.0).unwrap();
    assert_eq!(graph.stops[1].1, "Main only");
    let variant = graph
        .trips
        .iter()
        .find(|trip| trip.trip_id == "variant")
        .unwrap();
    let [departure, arrival] = variant.observed.as_slice() else {
        panic!("expected both shared visits, got {:?}", variant.observed);
    };
    assert_eq!(departure.1, graph.stops[0].0);
    assert_eq!(arrival.1, graph.stops[2].0);
    let partial = graph
        .trips
        .iter()
        .find(|trip| trip.trip_id == "variant-first-stop-unseen")
        .unwrap();
    assert_eq!(partial.observed.len(), 1);
    assert_eq!(partial.observed[0].1, arrival.1);
}

#[test]
fn a_string_line_retains_both_sides_of_an_unobserved_gap() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[
            (0, 980),
            (60, 1400),
            (120, 1600),
            (700, 2100),
            (760, 2500),
            (820, 2980),
            (880, 3200),
        ],
    );
    assert_eq!(result.cube.quality.trips_complete, 0);
    let (library, merged) = merged_day(&schedule, result);
    let graph = string_line(&library, &merged, ROUTE, 0, DATE.0).unwrap();
    let [run] = graph.trips.as_slice() else {
        panic!("expected one trace");
    };
    assert_eq!(run.observed.len(), 2);
    assert_eq!(run.observed[0].1, graph.stops[0].0);
    assert_eq!(run.observed[1].1, graph.stops[2].0);
    assert_ne!(run.observed_sections[0], run.observed_sections[1]);
}

#[test]
fn occupancy_counts_only_matched_points_inside_supported_passenger_service() {
    let schedule = schedule();
    let clock = Clock::fixed(-6 * 3600);
    let origin = clock.service_origin(DATE).unwrap();
    let mut buffer = RtBuffer::default();
    for (elapsed, meters, longitude, occupancy) in [
        (0, 800, LONGITUDE, 7),
        (30, 990, LONGITUDE, 7),
        (60, 1400, LONGITUDE, 1),
        (90, 1800, LONGITUDE + 0.003, 8),
        (120, 2000, LONGITUDE, 1),
        (180, 2600, LONGITUDE, 2),
        (240, 2900, LONGITUDE, 2),
        (300, 3050, LONGITUDE, 7),
        (360, 3400, LONGITUDE, 7),
    ] {
        let timestamp = (origin + i64::from(START + elapsed)) as f64;
        add_fix(
            &mut buffer,
            timestamp,
            TRIP,
            latitude(meters),
            longitude,
            occupancy,
        );
    }
    let result = run_day(&schedule, &mut buffer, &clock);
    assert!(result.cube.quality.off_route > 0);
    let counts = result
        .cube
        .route_hours
        .iter()
        .find(|row| row.hour == 8)
        .unwrap()
        .occupancy;
    assert_eq!(counts, [0, 2, 2, 0, 0, 0, 0, 0, 0]);
}

#[test]
fn a_single_terminal_gps_excursion_does_not_start_passenger_service() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[
            (-720, 900),
            (-660, 1000),
            (-600, 1040),
            (-540, 1000),
            (-480, 1000),
            (-420, 1000),
            (-360, 1000),
            (-300, 1000),
            (-240, 1000),
            (-180, 1000),
            (-120, 1000),
            (-60, 1000),
            (0, 1000),
            (30, 1500),
            (60, 2000),
            (90, 2500),
            (120, 3000),
            (180, 3200),
        ],
    );
    let service_seconds: f64 = result
        .cube
        .route_hours
        .iter()
        .map(|row| row.service_seconds_observed)
        .sum();
    let departure = result
        .events
        .iter()
        .find(|event| event.stop_index == 0)
        .unwrap();
    assert!(
        (departure.observed - START).abs() < 15,
        "first pickup: {departure:?}"
    );
    assert!(
        (110.0..=125.0).contains(&service_seconds),
        "{service_seconds}"
    );
}

#[test]
fn a_single_gps_excursion_does_not_arrive_at_the_final_dropoff() {
    let schedule = schedule();
    let result = analyze(
        &schedule,
        &[
            (-30, 950),
            (0, 1000),
            (30, 1500),
            (60, 2000),
            (90, 2500),
            (120, 2940),
            (180, 2990),
            (240, 2940),
            (300, 2940),
            (360, 2940),
            (420, 2940),
            (480, 2940),
            (510, 2940),
            (540, 3000),
            (570, 3200),
        ],
    );
    let service_seconds: f64 = result
        .cube
        .route_hours
        .iter()
        .map(|row| row.service_seconds_observed)
        .sum();
    let arrival = result
        .events
        .iter()
        .find(|event| event.stop_index == 2)
        .unwrap();
    assert!(
        (arrival.observed - START - 530).abs() < 15,
        "final dropoff: {arrival:?}"
    );
    assert!(
        (510.0..=545.0).contains(&service_seconds),
        "{service_seconds}"
    );
}
