import {mount} from 'svelte';
import './styles/app.css';
import Archive from './views/Archive.svelte';

mount(Archive, {target: document.querySelector('#app')!});
